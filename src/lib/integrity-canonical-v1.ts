import { createHash } from 'node:crypto';

/**
 * Constrained canonical JSON profile for Master Brain integrity protocol v1.
 *
 * This is intentionally not advertised as full RFC 8785/JCS. It accepts only
 * JSON-like values with safe-integer numbers so every supported value has one
 * unambiguous UTF-8 representation across implementations.
 */
export const INTEGRITY_CANONICAL_PROFILE_V1 = 'master-brain-integrity-canonical-v1' as const;

function assertWellFormedUnicode(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError(`[IntegrityCanonicalV1] invalid Unicode in ${label}`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError(`[IntegrityCanonicalV1] invalid Unicode in ${label}`);
    }
  }
}

function encode(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null';

  if (typeof value === 'string') {
    assertWellFormedUnicode(value, 'string');
    return JSON.stringify(value);
  }

  if (typeof value === 'boolean') return value ? 'true' : 'false';

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError('[IntegrityCanonicalV1] numbers must be finite safe integers');
    }
    return Object.is(value, -0) ? '0' : String(value);
  }

  if (typeof value !== 'object') {
    throw new TypeError(`[IntegrityCanonicalV1] unsupported value type: ${typeof value}`);
  }

  if (ancestors.has(value)) {
    throw new TypeError('[IntegrityCanonicalV1] cycle detected');
  }
  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      const ownKeys = Reflect.ownKeys(value);
      for (const key of ownKeys) {
        if (typeof key === 'symbol') {
          throw new TypeError('[IntegrityCanonicalV1] symbol array properties are unsupported');
        }
        if (key === 'length') continue;
        if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) {
          throw new TypeError('[IntegrityCanonicalV1] non-index array properties are unsupported');
        }
      }

      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new TypeError('[IntegrityCanonicalV1] sparse arrays are unsupported');
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
          throw new TypeError('[IntegrityCanonicalV1] array accessors are unsupported');
        }
        items.push(encode(descriptor.value, ancestors));
      }
      return `[${items.join(',')}]`;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('[IntegrityCanonicalV1] only plain objects are supported');
    }

    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key === 'symbol')) {
      throw new TypeError('[IntegrityCanonicalV1] symbol object keys are unsupported');
    }

    const stringKeys = keys as string[];
    for (const key of stringKeys) {
      assertWellFormedUnicode(key, 'object key');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        throw new TypeError('[IntegrityCanonicalV1] non-enumerable properties and accessors are unsupported');
      }
    }

    stringKeys.sort();
    const members = stringKeys.map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) {
        throw new TypeError('[IntegrityCanonicalV1] object property changed during canonicalization');
      }
      return `${JSON.stringify(key)}:${encode(descriptor.value, ancestors)}`;
    });
    return `{${members.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Returns the exact canonical JSON text whose UTF-8 bytes are hashed by v1.
 * Object keys use JavaScript UTF-16 code-unit order; array order is preserved.
 */
export function canonicalizeIntegrityPayloadV1(value: unknown): string {
  return encode(value, new Set<object>());
}

/** SHA-256 lowercase hexadecimal digest of the exact canonical UTF-8 bytes. */
export function integrityPayloadDigestV1(value: unknown): string {
  return createHash('sha256')
    .update(canonicalizeIntegrityPayloadV1(value), 'utf8')
    .digest('hex');
}
