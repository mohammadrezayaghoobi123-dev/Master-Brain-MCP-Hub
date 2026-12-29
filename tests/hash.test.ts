import { describe, it, expect } from 'vitest';
import { autoMemoryOperationId, contentHash } from '../src/lib/hash.js';

describe('contentHash', () => {
  it('returns 64-char hex SHA-256', () => {
    const h = contentHash('hello');
    expect(h).toMatch(/^[a-f0-9]{64}$/);
  });

  it('is stable for identical input', () => {
    expect(contentHash('decision: use postgres')).toBe(
      contentHash('decision: use postgres')
    );
  });

  it('normalizes whitespace so trivial formatting does not evade dedup', () => {
    const a = contentHash('foo   bar\n\nbaz');
    const b = contentHash('foo bar baz');
    expect(a).toBe(b);
  });

  it('differs for different semantic content', () => {
    expect(contentHash('alpha')).not.toBe(contentHash('beta'));
  });
});


describe('autoMemoryOperationId', () => {
  it('is deterministic for the same persisted claim owner', () => {
    const owner = '123e4567-e89b-42d3-a456-426614174000';
    expect(autoMemoryOperationId(owner)).toBe(autoMemoryOperationId(owner));
    expect(autoMemoryOperationId(owner)).toMatch(/^auto-memory-[a-f0-9]{64}$/);
  });

  it('creates a distinct key for a new intentional claim even with identical content', () => {
    expect(autoMemoryOperationId('123e4567-e89b-42d3-a456-426614174000'))
      .not.toBe(autoMemoryOperationId('123e4567-e89b-42d3-a456-426614174001'));
  });

  it('rejects empty or oversized owner tokens', () => {
    expect(() => autoMemoryOperationId('')).toThrow(/Invalid Auto-Memory owner token/);
    expect(() => autoMemoryOperationId('x'.repeat(129))).toThrow(/Invalid Auto-Memory owner token/);
  });
});
