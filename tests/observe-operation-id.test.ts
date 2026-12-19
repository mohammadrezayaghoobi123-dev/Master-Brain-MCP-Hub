import { beforeEach, describe, expect, it, vi } from 'vitest';

const { processInteraction } = vi.hoisted(() => ({
  processInteraction: vi.fn(),
}));

vi.mock('../src/middleware/auto-memory.js', () => ({
  getAutoMemory: () => ({ processInteraction }),
}));

import { brainObserve, observeSchema } from '../src/tools/observe.js';

const validObserve = {
  request: 'A durable decision was made',
  response: 'Persist the decision',
};

describe('brain_observe operationId contract', () => {
  beforeEach(() => {
    processInteraction.mockReset();
    processInteraction.mockResolvedValue({ saved: true });
  });

  it('accepts an optional printable ASCII operationId', () => {
    expect(observeSchema.parse({
      ...validObserve,
      operationId: 'caller-observe-op-001',
    }).operationId).toBe('caller-observe-op-001');
    expect(observeSchema.parse(validObserve).operationId).toBeUndefined();
  });

  it.each(['', '   ', 'contains\nnewline', 'non-ascii-å', 'x'.repeat(256)])(
    'rejects invalid operation IDs before Auto-Memory is invoked',
    (operationId) => {
      expect(() => observeSchema.parse({ ...validObserve, operationId })).toThrow();
      expect(processInteraction).not.toHaveBeenCalled();
    },
  );

  it('passes the caller operationId unchanged to Auto-Memory', async () => {
    const parsed = observeSchema.parse({
      ...validObserve,
      operationId: 'caller-observe-op-001',
    });
    const result = await brainObserve(parsed);

    expect(result.success).toBe(true);
    expect(processInteraction).toHaveBeenCalledWith(
      validObserve.request,
      validObserve.response,
      {
        tool: 'claude-code',
        session_id: undefined,
        project: undefined,
      },
      'caller-observe-op-001',
    );
  });
});
