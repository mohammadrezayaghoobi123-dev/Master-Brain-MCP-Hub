import { beforeEach, describe, expect, it, vi } from 'vitest';

const { saveMock } = vi.hoisted(() => ({ saveMock: vi.fn() }));
vi.mock('../src/brain/client.js', () => ({
  getBrainClient: () => ({ save: saveMock }),
}));

import { brainSave, saveSchema, saveToolDefinition } from '../src/tools/save.js';

const validSave = {
  content: 'Operation identity contract test',
  type: 'decision',
  tags: ['contract'],
};

describe('brain_save operationId contract', () => {
  beforeEach(() => {
    saveMock.mockReset();
    saveMock.mockResolvedValue({
      id: 'saved-entry',
      type: 'decision',
      content: validSave.content,
      tags: ['contract'],
      timestamp: '2026-12-19T00:00:00.000Z',
      source: { tool: 'claude-code' },
    });
  });

  it('passes operationId unchanged from MCP handler to BrainClient', async () => {
    const result = await brainSave({ ...validSave, operationId: 'caller-op-001' });
    expect(result.success).toBe(true);
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({ content: validSave.content }),
      'caller-op-001',
    );
  });

  it('accepts an optional caller-supplied printable ASCII operation ID', () => {
    expect(saveSchema.parse({ ...validSave, operationId: 'caller-op-001' }).operationId)
      .toBe('caller-op-001');
    expect(saveSchema.parse(validSave).operationId).toBeUndefined();
  });

  it.each(['', '   ', 'contains\nnewline', 'non-ascii-å', 'x'.repeat(256)])(
    'rejects invalid operation IDs in the Zod schema',
    (operationId) => {
      expect(() => saveSchema.parse({ ...validSave, operationId })).toThrow();
    },
  );

  it('keeps the published JSON schema aligned with the Zod constraints', () => {
    const property = saveToolDefinition.inputSchema.properties.operationId as {
      type: string;
      minLength: number;
      maxLength: number;
      pattern: string;
    };
    expect(property.type).toBe('string');
    expect(property.minLength).toBe(1);
    expect(property.maxLength).toBe(255);
    const pattern = new RegExp(property.pattern);
    for (const valid of ['caller-op-001', 'a'.repeat(255), 'op:2026.12']) {
      expect(pattern.test(valid)).toBe(true);
    }
    for (const invalid of ['', '   ', 'contains\nnewline', 'non-ascii-å', 'x'.repeat(256)]) {
      expect(pattern.test(invalid)).toBe(false);
    }
  });
});
