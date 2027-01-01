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

import { mkdtempSync, readFileSync as readText, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('CI generates unique masked ephemeral service credentials before exporting them to later steps', () => {
  const setup = workflow.match(
    /- name: Generate ephemeral CI credentials\n        shell: bash\n        run: \|\n([\s\S]*?)(?=\n      - name: Checkout Hub revision)/,
  );
  assert.ok(setup, 'workflow must generate credentials in a dedicated step before service setup');
  const script = setup[1].split('\n').map((line) => line.startsWith('          ') ? line.slice(10) : line).join('\n');

  const runSetup = () => {
    const directory = mkdtempSync(join(tmpdir(), 'brain-ci-credentials-'));
    const envFile = join(directory, 'github-env');
    try {
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ENV: envFile },
      });
      assert.equal(result.status, 0, 'credential setup script must exit successfully');
      const exported = readText(envFile, 'utf8');
      const value = (name) => {
        const match = exported.match(new RegExp('^' + name + '=([^\r\n]+)$', 'm'));
        assert.ok(match, name + ' must be exported for later CI steps');
        return match[1];
      };
      return { exported, output: result.stdout, value };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  const first = runSetup();
  const second = runSetup();
  const names = [
    'BACKEND_API_TOKEN_A',
    'BACKEND_API_TOKEN_B',
    'MASTER_BRAIN_API_TOKEN',
    'BRAIN_DB_APP_PASSWORD',
    'BRAIN_DB_MIGRATOR_PASSWORD',
  ];
  const firstValues = Object.fromEntries(names.map((name) => [name, first.value(name)]));
  const secondValues = Object.fromEntries(names.map((name) => [name, second.value(name)]));

  for (const name of names) {
    assert.ok(/^[a-f0-9]{48,64}$/.test(firstValues[name]), name + ' must be a cryptographically random hex value');
    assert.ok(firstValues[name] !== secondValues[name], name + ' must be fresh for each run');
    assert.ok(first.output.includes('::add-mask::' + firstValues[name]), name + ' must be masked before export');
  }

  assert.ok(
    first.value('MASTER_BRAIN_DATABASE_URL') ===
      'postgres://brain_app:' + firstValues.BRAIN_DB_APP_PASSWORD + '@127.0.0.1:5432/brain',
    'database URL must be derived from the generated app password',
  );
  const targets = JSON.parse(first.value('BRAIN_CONFORMANCE_TARGETS'));
  const expectedTokens = [
    firstValues.BACKEND_API_TOKEN_A,
    firstValues.BACKEND_API_TOKEN_B,
    firstValues.MASTER_BRAIN_API_TOKEN,
  ];
  assert.ok(
    targets.length === 3 && targets.every((target, index) => target.token === expectedTokens[index]),
    'conformance targets must use the generated service tokens',
  );
  assert.doesNotMatch(workflow, /ci-only-(?:backend-scope|master-brain-deployment)-token|brain_(?:app|migrator)_test_password/);
});

test('PostgreSQL CI service image is pinned to an immutable OCI digest', () => {
  const image = workflow.match(/^\\s+image:\\s*(\\S+)\\s*$/m)?.[1];
  assert.ok(
    image && /^postgres(?::16)?@sha256:[a-f0-9]{64}$/.test(image),
    'PostgreSQL service must use a digest-pinned official image rather than a mutable tag',
  );
});
