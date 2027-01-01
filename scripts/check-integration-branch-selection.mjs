import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const chainPrefixes = [
  'ci/integrity-coordinator-integration-gates-',
  'security/integrity-local-store-v1-',
  'security/async-integrity-coordinator-v1-',
  'security/authorization-evidence-binding',
  'security/integrity-store-rollback-poisoning',
  'security/ed25519-signer-proof-verifier-',
  'security/ed25519-witness-response-verifier-',
];

assert.doesNotMatch(
  workflow,
  /startsWith\(github\.head_ref,\s*'(?:ci|security)\/'\)/,
  'generic ci/ or security/ selectors must not enable expensive integration gates'
);
for (const prefix of chainPrefixes) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(`startsWith\\(github\\.head_ref, '${escaped}'\\)`, 'g');
  assert.equal(
    workflow.match(expression)?.length ?? 0,
    6,
    `expected ${prefix} to be used consistently by all four integration gates, backend version check, and Backend pin`
  );
}

const selected = branch => chainPrefixes.some(prefix => branch.startsWith(prefix));
for (const branch of [
  'ci/integrity-coordinator-integration-gates-20270101',
  'security/integrity-local-store-v1-20261231',
  'security/async-integrity-coordinator-v1-20261231',
  'security/authorization-evidence-binding-20270101',
  'security/authorization-evidence-binding-v2-20270101',
  'security/integrity-store-rollback-poisoning-v2-20270101',
  'security/ed25519-signer-proof-verifier-v2-20270102',
  'security/ed25519-witness-response-verifier-v1-20270102',
]) assert.equal(selected(branch), true, `integrity chain branch was not selected: ${branch}`);
for (const branch of ['ci/unrelated-feature', 'security/unrelated-project', 'feature/integrity-coordinator']) {
  assert.equal(selected(branch), false, `unrelated branch was selected: ${branch}`);
}
console.log('PASS: only the integrity coordinator branch families select expensive integration gates');
