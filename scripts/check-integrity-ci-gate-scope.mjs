import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const requiredPrefixes = [
  'ci/integrity-coordinator-',
  'security/integrity-',
  'security/async-integrity-',
  'security/authorization-evidence-',
];

function jobBlock(name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `workflow job is missing: ${name}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [a-z0-9_-]+:$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function conditionOf(block, label) {
  const match = /^    if:\s*(.+)$/m.exec(block);
  assert.ok(match, `${label}: missing job condition`);
  return match[1];
}

function assertScoped(condition, label) {
  for (const prefix of requiredPrefixes) {
    assert.ok(
      condition.includes(`startsWith(github.head_ref, '${prefix}')`),
      `${label}: missing exact integrity branch family ${prefix}`,
    );
  }
  assert.ok(
    !condition.includes("startsWith(github.head_ref, 'security/')"),
    `${label}: broad security selector can attach unrelated branches to this integration gate`,
  );
  assert.ok(
    !condition.includes("startsWith(github.head_ref, 'ci/')"),
    `${label}: broad CI selector can attach unrelated branches to this integration gate`,
  );
}

for (const job of [
  'integration-contract',
  'integration-backend-contract',
  'eai-again-dns-integration',
  'p1-release-gate',
]) {
  assertScoped(conditionOf(jobBlock(job), job), job);
}

const backendCommitLine = workflow.split('\n').find((line) => line.trimStart().startsWith('BACKEND_COMMIT:'));
assert.ok(backendCommitLine, 'integration-backend-contract: BACKEND_COMMIT selector is missing');
assertScoped(backendCommitLine, 'BACKEND_COMMIT');
assert.ok(
  backendCommitLine.includes('6e86e3c0a7fa274c58fa5113e45d98eaef7688b4'),
  'integrity coordinator branches must use the pinned Backend PR #73 candidate',
);

const backendJob = jobBlock('integration-backend-contract');
const contractStep = backendJob.split('\n').find((line) => line.startsWith('        if:'));
assert.ok(contractStep, 'Backend contract-version step is missing its branch condition');
assertScoped(contractStep.trim().slice(3), 'Backend contract-version step');

console.log('Integrity coordinator CI gate selectors are narrowly scoped and consistent.');
