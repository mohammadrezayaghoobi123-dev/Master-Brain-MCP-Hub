import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../.github/workflows/cross-repository-contract-conformance.yml', import.meta.url), 'utf8');
const start = workflow.match(/- name: Start pinned backend services[\s\S]*?(?=\n      - name:)/)?.[0];
assert.ok(start, 'service startup step must exist');
const conformance = workflow.match(/- name: Run shared HTTP contract conformance and Hub tenant-binding tests[\s\S]*?(?=\n      - name:)/)?.[0];
assert.ok(conformance, 'conformance test step must exist');

test('service credentials are inherited from shell environment, never passed as env argv', () => {
  assert.doesNotMatch(start, /nohup\s+env\b[^\n]*(?:API_TOKEN|DATABASE_URL)=/);
  assert.match(start, /export API_TOKEN="\$BACKEND_API_TOKEN_A"/);
  assert.match(start, /export API_TOKEN="\$BACKEND_API_TOKEN_B"/);
  assert.match(start, /export API_TOKEN="\$MASTER_BRAIN_API_TOKEN"/);
  assert.match(start, /export DATABASE_URL="\$MASTER_BRAIN_DATABASE_URL"/);
  assert.match(start, /nohup npm start/);
  assert.match(start, /nohup node src\/index\.js/);
  assert.doesNotMatch(start, /curl[^\n]*-H\s+"Authorization: Bearer/);
  assert.match(start, /curl --silent --show-error --fail --config -/);
});

test('CI executes the secret-argv regression test in a valid multiline run block', () => {
  assert.match(
    conformance,
    /run:\s*\|\s*\n\s*npm exec -- vitest run tests\/cross-repository-contract-conformance\.integration\.test\.ts tests\/auto-memory-tenant-binding\.test\.ts\s*\n\s*node --test tests\/workflow-secret-argv\.test\.mjs/,
  );
});
