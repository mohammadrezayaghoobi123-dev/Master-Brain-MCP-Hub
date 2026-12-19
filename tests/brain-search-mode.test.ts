import { describe, expect, it } from 'vitest';
import { searchSchema, searchToolDefinition } from '../src/tools/search.js';

describe('brain_search capability contract', () => {
  it('defaults omitted mode to the canonical Backend-supported keyword mode', () => {
    expect(searchSchema.parse({ query: 'atomic integration' }).mode).toBe('keyword');
    expect(searchToolDefinition.inputSchema.properties.mode.default).toBe('keyword');
  });

  it('does not advertise semantic or hybrid retrieval as implemented', () => {
    expect(searchToolDefinition.description).toContain('keyword');
    expect(searchToolDefinition.description).toContain('501');
  });
});
