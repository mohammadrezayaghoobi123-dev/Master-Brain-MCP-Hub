import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

interface ConformanceTarget {
  name: string;
  implementation: 'the-brain' | 'master-brain-infra';
  baseUrl: string;
  token: string;
  orgId: string;
  projectId: string;
  scopeModel: 'org-project' | 'deployment';
}

interface ContractFixture {
  databaseIsolation: {
    scopeModel: string;
    scopeColumns: string[];
    tables: string[];
    rowLevelSecurity: string;
    transactionContext: string;
    sharedProcessMultiTenant: boolean;
  };
  identity: { endpoint: string; identityVersion: number; role: string };
  entry: { createEndpoint: string; idempotencyHeader: string; operationId: { maxLength: number } };
  resolution: { endpoint: string; missingReceipt: { found: boolean }; readOnly: boolean; missingReceiptIsNotTerminalProof: boolean };
  terminalization: { endpoint: string; fenceReplayIsStable: boolean; mustSerializeWithCreate: boolean };
  tombstone: { resolveCode: string; mustNotReplayDeletedEntry: boolean };
  implementations: Record<string, { scopeModel: string; isolation: string }>;
}

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/brain-contract-conformance.v1.json', import.meta.url), 'utf8'),
) as ContractFixture;

describe('Master_Brain Stage 1 database isolation descriptor', () => {
  it('records all tenant tables and the single-deployment RLS boundary', () => {
    expect(fixture.databaseIsolation).toEqual({
      scopeModel: 'deployment',
      scopeColumns: ['org_id', 'project_id'],
      tables: [
        'memory',
        'memory_idempotency',
        'brain_entries',
        'brain_entry_idempotency',
        'brain_operation_registry',
      ],
      rowLevelSecurity: 'FORCE ROW LEVEL SECURITY',
      transactionContext: 'transaction-local',
      sharedProcessMultiTenant: false,
    });
    expect(fixture.implementations['master-brain-infra'].scopeModel).toBe('deployment');
    expect(fixture.implementations['master-brain-infra'].isolation).toMatch(/FORCE RLS/);
  });
});

const targets = JSON.parse(process.env.BRAIN_CONFORMANCE_TARGETS ?? '[]') as ConformanceTarget[];
const required = process.env.BRAIN_CONFORMANCE_REQUIRED === 'true';
const requiredTargets = ['the-brain-org-a', 'the-brain-org-b', 'master-brain-infra'];

if (required && requiredTargets.some((name) => !targets.some((target) => target.name === name))) {
  throw new Error('Required cross-repository conformance targets are missing');
}
if (required && targets.length !== requiredTargets.length) {
  throw new Error('Unexpected cross-repository conformance target count');
}

if (targets.length === 0) {
  describe.skip('Cross-repository Brain contract conformance (external services not configured)', () => {
    it('requires BRAIN_CONFORMANCE_TARGETS to run the external integration suite', () => {});
  });
}

function operationId(): string {
  return `contract-conformance-${randomBytes(16).toString('hex')}`;
}

function entry(content: string) {
  return {
    type: 'decision' as const,
    content,
    summary: 'Shared cross-repository Brain contract conformance',
    tags: ['contract-conformance', 'integration'],
    source: { tool: 'manual' as const, project: 'master-brain-contract-conformance' },
    metadata: { conformanceRun: randomBytes(8).toString('hex') },
  };
}

const clients = new Map<string, BrainClient>(
  targets.map((target): [string, BrainClient] => [
    target.name,
    new BrainClient({ baseUrl: target.baseUrl, apiKey: target.token, timeoutMs: 10_000 }),
  ]),
);

for (const target of targets) {
  const brain = clients.get(target.name)!;

  describe(`Brain HTTP contract — ${target.name}`, () => {
    it('serves a fixed authenticated service identity and ignores caller-supplied scope headers', async () => {
      expect(target.scopeModel).toBe(fixture.implementations[target.implementation].scopeModel);

      const authenticated = await fetch(`${target.baseUrl}${fixture.identity.endpoint.replace('GET ', '')}`, {
        headers: {
          Authorization: `Bearer ${target.token}`,
          'x-org-id': 'attacker-selected-org',
          'x-project-id': 'attacker-selected-project',
        },
      });
      expect(authenticated.status).toBe(200);
      await expect(authenticated.json()).resolves.toMatchObject({
        identityVersion: fixture.identity.identityVersion,
        orgId: target.orgId,
        projectId: target.projectId,
        role: fixture.identity.role,
      });

      const anonymous = await fetch(`${target.baseUrl}/api/brain/identity`);
      expect(anonymous.status).toBe(401);
    });

    it('replays the original idempotent entry and rejects key reuse with a different payload', async () => {
      const id = operationId();
      const payload = entry(`idempotency-${randomBytes(8).toString('hex')}`);
      const first = await brain.save(payload, id);
      const replay = await brain.save(payload, id);

      expect(replay).toEqual(first);
      await expect(brain.save({ ...payload, content: 'different payload under the same operation ID' }, id))
        .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR', details: { status: 409 } });
    });

    it('rejects an Idempotency-Key outside the shared printable-ASCII length contract', async () => {
      const payload = entry(`invalid-key-${randomBytes(8).toString('hex')}`);
      const response = await fetch(`${target.baseUrl}${fixture.entry.createEndpoint.replace('POST ', '')}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${target.token}`,
          'Content-Type': 'application/json',
          [fixture.entry.idempotencyHeader]: 'x'.repeat(fixture.entry.operationId.maxLength + 1),
        },
        body: JSON.stringify(payload),
      });
      expect(response.status).toBe(400);
    });

    it('keeps resolve observational: found=false does not prevent a later create', async () => {
      const id = operationId();
      await expect(brain.resolveOperation(id)).resolves.toEqual(fixture.resolution.missingReceipt);
      const saved = await brain.save(entry(`resolve-read-only-${randomBytes(8).toString('hex')}`), id);
      await expect(brain.resolveOperation(id)).resolves.toMatchObject({
        found: true,
        status: 201,
        entry: saved,
      });
    });

    it('persists a stable terminalization fence and rejects a delayed create', async () => {
      const id = operationId();
      const first = await brain.terminalizeOperation(id);
      expect(first).toMatchObject({ operationId: id, found: false, terminalized: true });
      if (first.found) throw new Error('Expected a negative terminalization fence');

      const replay = await brain.terminalizeOperation(id);
      expect(replay).toEqual(first);
      await expect(brain.save(entry(`delayed-create-${randomBytes(8).toString('hex')}`), id))
        .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR', details: { status: 409 } });
    });

    it('returns the committed positive receipt from terminalization', async () => {
      const id = operationId();
      const payload = entry(`positive-terminalization-${randomBytes(8).toString('hex')}`);
      const saved = await brain.save(payload, id);
      const first = await brain.terminalizeOperation(id);
      expect(first).toMatchObject({
        operationId: id,
        found: true,
        status: 201,
        entry: saved,
      });
      await expect(brain.terminalizeOperation(id)).resolves.toEqual(first);
      await expect(brain.resolveOperation(id)).resolves.toMatchObject({
        found: true,
        status: 201,
        entry: saved,
      });
    });

    it('retains a tombstone and never replays a deleted entry', async () => {
      const id = operationId();
      const saved = await brain.save(entry(`tombstone-${randomBytes(8).toString('hex')}`), id);
      await brain.delete(saved.id);

      await expect(brain.resolveOperation(id)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409, backendCode: fixture.tombstone.resolveCode },
      });
      await expect(brain.save(entry('must not resurrect a tombstoned operation'), id))
        .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR', details: { status: 409 } });
    });

    it('serializes deletion against same-key replay and keeps the tombstone authoritative', async () => {
      const id = operationId();
      const payload = entry(`delete-replay-race-${randomBytes(8).toString('hex')}`);
      const saved = await brain.save(payload, id);

      const [replayResult, deleteResult] = await Promise.allSettled([
        brain.save(payload, id),
        brain.delete(saved.id),
      ]);

      expect(deleteResult.status).toBe('fulfilled');
      if (replayResult.status === 'fulfilled') {
        expect(replayResult.value).toEqual(saved);
      } else {
        expect(replayResult.reason).toMatchObject({
          code: 'BRAIN_HTTP_ERROR',
          details: { status: 409, backendCode: fixture.tombstone.resolveCode },
        });
      }

      await expect(brain.resolveOperation(id)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409, backendCode: fixture.tombstone.resolveCode },
      });
      await expect(brain.save(payload, id)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409, backendCode: fixture.tombstone.resolveCode },
      });
    });

    it('serializes a create-versus-terminalize race into one durable terminal state', async () => {
      const id = operationId();
      const payload = entry(`race-${randomBytes(8).toString('hex')}`);
      const [createResult, terminalizeResult] = await Promise.allSettled([
        brain.save(payload, id),
        brain.terminalizeOperation(id),
      ]);

      expect(terminalizeResult.status).toBe('fulfilled');
      if (terminalizeResult.status !== 'fulfilled') throw terminalizeResult.reason;
      const terminal = terminalizeResult.value;

      if (terminal.found) {
        expect(createResult.status).toBe('fulfilled');
        if (createResult.status !== 'fulfilled') throw createResult.reason;
        expect(createResult.value).toEqual(terminal.entry);
      } else {
        expect(terminal.terminalized).toBe(true);
        expect(createResult.status).toBe('rejected');
        await expect(brain.save(payload, id)).rejects.toMatchObject({
          code: 'BRAIN_HTTP_ERROR',
          details: { status: 409 },
        });
      }

      expect(await brain.terminalizeOperation(id)).toEqual(terminal);
    });
  });
}

const tenantTargets = targets.filter((target) => target.implementation === 'the-brain');
if (tenantTargets.length >= 2) {
  describe('The-Brain organization/project isolation', () => {
    it('isolates identical operation IDs across distinct authenticated org/project scopes', async () => {
      const left = tenantTargets[0]!;
      const right = tenantTargets[1]!;
      const leftBrain = clients.get(left.name)!;
      const rightBrain = clients.get(right.name)!;
      const [leftIdentity, rightIdentity] = await Promise.all([
        leftBrain.identity(),
        rightBrain.identity(),
      ]);
      expect(leftIdentity.orgId).not.toBe(rightIdentity.orgId);
      expect(leftIdentity.projectId).not.toBe(rightIdentity.projectId);

      const id = operationId();
      const payload = entry(`same-operation-id-cross-scope-${randomBytes(8).toString('hex')}`);
      const leftSaved = await leftBrain.save(payload, id);

      await expect(rightBrain.resolveOperation(id)).resolves.toEqual({ found: false });
      const rightSaved = await rightBrain.save(payload, id);
      expect(rightSaved.id).not.toBe(leftSaved.id);

      await expect(leftBrain.resolveOperation(id)).resolves.toMatchObject({
        found: true,
        entry: leftSaved,
      });
      await expect(rightBrain.resolveOperation(id)).resolves.toMatchObject({
        found: true,
        entry: rightSaved,
      });
    });
  });
}
