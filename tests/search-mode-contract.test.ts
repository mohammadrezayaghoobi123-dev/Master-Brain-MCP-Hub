import { describe, expect, it } from 'vitest';
import { searchSchema, searchToolDefinition } from '../src/tools/search.js';

describe('brain_search mode contract', () => {
  it.each(['keyword', 'hybrid'] as const)('accepts supported mode %s', (mode) => {
    expect(searchSchema.safeParse({ query: 'ledger fencing', mode }).success).toBe(true);
  });

  it('rejects semantic mode because the Backend returns HTTP 501 for it', () => {
    expect(searchSchema.safeParse({ query: 'ledger fencing', mode: 'semantic' }).success).toBe(false);
  });

  it('advertises only Backend-supported search modes to MCP clients', () => {
    expect(searchToolDefinition.inputSchema.properties.mode.enum).toEqual(['keyword', 'hybrid']);
    expect(searchToolDefinition.description).not.toContain('semantic');
  });
});
