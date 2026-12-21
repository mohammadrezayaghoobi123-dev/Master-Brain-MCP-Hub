// Content hashing for deduplication — cryptographic, not rolling integer.
import { createHash } from 'node:crypto';

/**
 * SHA-256 hex digest of normalized content.
 * Normalization collapses whitespace so trivial formatting changes do not
 * bypass deduplication.
 */
export function contentHash(content: string): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}


/**
 * Stable Backend operation ID for one durable Auto-Memory claim.
 * The owner token is already persisted in the dedup row; domain separation
 * makes this ID stable across restart without reusing IDs for later claims
 * that happen to contain identical content.
 */
export function autoMemoryOperationId(ownerToken: string): string {
  if (typeof ownerToken !== 'string' || ownerToken.length < 16 || ownerToken.length > 128) {
    throw new TypeError('Invalid Auto-Memory owner token');
  }
  const digest = createHash('sha256')
    .update('master-brain-auto-memory-operation-v1\\n', 'utf8')
    .update(ownerToken, 'utf8')
    .digest('hex');
  return `auto-memory-${digest}`;
}
