import { describe, expect, it } from 'vitest';
import { searchSchema, searchToolDefinition } from '../src/tools/search.js';

describe('brain_search mode contract', () => {
  it.each(['semantic', 'keyword', 'hybrid'] as const)('accepts declared mode %s', (mode) => {
    expect(searchSchema.safeParse({ query: 'ledger fencing', mode }).success).toBe(true);
  });

  it('defaults to keyword unless a caller explicitly selects another mode', () => {
    expect(searchSchema.parse({ query: 'ledger fencing' }).mode).toBe('keyword');
    expect(searchToolDefinition.inputSchema.properties.mode.default).toBe('keyword');
  });

  it('declares semantic availability as Backend-enforced and forbids silent fallback', () => {
    expect(searchToolDefinition.inputSchema.properties.mode.enum).toEqual([
      'semantic',
      'keyword',
      'hybrid',
    ]);
    expect(searchToolDefinition.description).toContain('structured error without fallback');
    expect(searchToolDefinition.inputSchema.properties.mode.description).toContain('never silently falls back');
  });
});