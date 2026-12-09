import { describe, expect, it } from 'vitest';
import { searchSchema, searchToolDefinition } from '../src/tools/search.js';

describe('brain_search mode contract', () => {
  it.each(['keyword', 'semantic', 'hybrid'] as const)('accepts supported mode %s', (mode) => {
    expect(searchSchema.safeParse({ query: 'ledger fencing', mode }).success).toBe(true);
  });

  it('advertises all contract modes while Backend controls availability', () => {
    expect(searchToolDefinition.inputSchema.properties.mode.enum).toEqual([
      'keyword',
      'semantic',
      'hybrid',
    ]);
    expect(searchToolDefinition.description).toContain('semantic');
    expect(searchToolDefinition.description).toContain('without fallback');
  });
});
