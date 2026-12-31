import assert from 'node:assert/strict';
import test from 'node:test';
import { assertProjectOwnerApproval } from './check-contract-approval.mjs';

test('rejects changed contracts without an explicit project-owner approval marker', () => {
  assert.throws(
    () => assertProjectOwnerApproval('**Version:** 1.3.0\n', 'api_contract.md'),
    /explicit Project-owner approval marker/,
  );
});

test('rejects a pending approval status even if an approval marker is present', () => {
  assert.throws(
    () => assertProjectOwnerApproval('**Project-owner approval:** APPROVED\nPending explicit project-owner approval', 'api_contract.md'),
    /approval pending or proposal-only status/,
  );
});

test('accepts an explicit project-owner approval marker with no pending status', () => {
  assert.doesNotThrow(() => assertProjectOwnerApproval(
    '**Project-owner approval:** APPROVED\n**Version:** 1.2.1',
    'data_contract.md',
  ));
});
