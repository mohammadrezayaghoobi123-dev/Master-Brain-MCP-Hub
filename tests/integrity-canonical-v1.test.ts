import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  canonicalizeIntegrityPayloadV1,
  integrityPayloadDigestV1,
} from '../src/lib/integrity-canonical-v1.js';

interface CanonicalVector {
  name: string;
  input: unknown;
  canonical: string;
  sha256: string;
}

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/integrity-canonical-v1.json', import.meta.url), 'utf8')
) as { profile: string; vectors: CanonicalVector[] };

describe('integrity canonical payload v1', () => {
  it('uses the versioned shared fixture profile', () => {
    expect(fixture.profile).toBe('master-brain-integrity-canonical-v1');
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(2);
  });

  it.each(fixture.vectors)('matches the cross-language vector: $name', (vector) => {
    expect(canonicalizeIntegrityPayloadV1(vector.input)).toBe(vector.canonical);
    expect(integrityPayloadDigestV1(vector.input)).toBe(vector.sha256);
  });

  it('sorts object keys while preserving array order', () => {
    expect(canonicalizeIntegrityPayloadV1({ z: 1, a: [{ y: 2, x: 1 }, 3] }))
      .toBe('{"a":[{"x":1,"y":2},3],"z":1}');
  });

  it('normalizes negative zero to the canonical integer zero', () => {
    expect(canonicalizeIntegrityPayloadV1({ value: -0 })).toBe('{"value":0}');
  });

  it.each([
    ['fractional numbers', { value: 1.5 }],
    ['unsafe integers', { value: Number.MAX_SAFE_INTEGER + 1 }],
    ['non-finite numbers', { value: Number.NaN }],
    ['undefined properties', { value: undefined }],
    ['bigints', { value: 1n }],
    ['dates', { value: new Date('2026-01-01T00:00:00.000Z') }],
  ])('rejects unsupported canonical data: %s', (_label, value) => {
    expect(() => canonicalizeIntegrityPayloadV1(value)).toThrow();
  });

  it('rejects cyclic objects and sparse arrays', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalizeIntegrityPayloadV1(cyclic)).toThrow(/cycle/i);
    expect(() => canonicalizeIntegrityPayloadV1([, 1])).toThrow(/sparse/i);
  });

  it('rejects unpaired UTF-16 surrogates instead of emitting ambiguous bytes', () => {
    expect(() => canonicalizeIntegrityPayloadV1({ value: '\uD800' })).toThrow(/unicode/i);
  });
});
