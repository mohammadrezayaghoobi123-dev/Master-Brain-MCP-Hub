import { describe, expect, it } from 'vitest';
import { saveSchema, saveToolDefinition } from '../src/tools/save.js';

const validSave = {
  content: 'Operation identity contract test',
  type: 'decision',
  tags: ['contract'],
};

describe('brain_save operationId contract', () => {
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
