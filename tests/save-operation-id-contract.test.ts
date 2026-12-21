import { describe, expect, it } from 'vitest';
import { saveSchema, saveToolDefinition } from '../src/tools/save.js';

const validInput = {
  content: 'durable logical save',
  type: 'decision' as const,
  tags: ['contract'],
};

describe('brain_save caller-stable operationId contract', () => {
  it('accepts a printable ASCII operationId within the 255-character bound', () => {
    expect(saveSchema.safeParse({ ...validInput, operationId: 'save-operation-001' }).success).toBe(true);
    expect(saveSchema.safeParse({ ...validInput, operationId: '!'.repeat(255) }).success).toBe(true);
  });

  it.each(['', 'contains space', 'ümlaut', 'x'.repeat(256)])(
    'rejects invalid operationId %j',
    (operationId) => {
      expect(saveSchema.safeParse({ ...validInput, operationId }).success).toBe(false);
    },
  );

  it('publishes operationId as optional input with the same constraints', () => {
    expect(saveToolDefinition.inputSchema.properties.operationId).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 255,
      pattern: '^[\\x21-\\x7E]{1,255}$',
    });
    expect(saveToolDefinition.inputSchema.required).not.toContain('operationId');
  });
});
