import { describe, expect, it } from 'vitest';
import { saveSchema, saveToolDefinition } from '../src/tools/save.js';

describe('brain_save input contract', () => {
  const valid = {
    content: 'A durable decision',
    type: 'decision' as const,
    tags: ['decision', 'follow-up'],
  };

  it.each([[], [''], ['   '], ['\\t\\n'], ['valid', '   ']])(
    'rejects empty or whitespace-only tags: %j',
    (tags) => {
      expect(saveSchema.safeParse({ ...valid, tags }).success).toBe(false);
    },
  );

  it('trims valid tags without changing their case', () => {
    const parsed = saveSchema.safeParse({ ...valid, tags: ['  Decision ', ' FOLLOW-UP '] });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.tags).toEqual(['Decision', 'FOLLOW-UP']);
  });

  it('publishes the same bounds to MCP clients as runtime validation', () => {
    const properties = saveToolDefinition.inputSchema.properties;
    expect(properties.content).toMatchObject({ type: 'string', minLength: 1, maxLength: 10_000 });
    expect(properties.summary).toMatchObject({ type: 'string', maxLength: 200 });
    expect(properties.tags).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(properties.tags.items).toMatchObject({ type: 'string', minLength: 1, pattern: '\\\\S' });
  });
});
