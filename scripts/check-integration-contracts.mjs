import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

function fail(message) {
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

function versionOf(content, label) {
  const match = /^\\*\\*Version:\\*\\*\\s+(\\d+\\.\\d+\\.\\d+)/m.exec(content);
  if (!match) throw new Error(`${label}: missing semantic contract version`);
  return match[1];
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function assertContains(content, needle, label) {
  if (!content.includes(needle)) throw new Error(`${label}: missing required contract/runtime marker: ${needle}`);
}

async function main() {
  const [dataContract, apiContract, dedupSource, brainClient] = await Promise.all([
    readFile('CONTRACTS/data_contract.md', 'utf8'),
    readFile('CONTRACTS/api_contract.md', 'utf8'),
    readFile('src/lib/dedup-store.ts', 'utf8'),
    readFile('src/brain/client.ts', 'utf8'),
  ]);

  const table = /CREATE TABLE content_hashes \\(([\\s\\S]*?)\\);/.exec(dataContract)?.[1];
  if (!table) throw new Error('data_contract.md: content_hashes schema block missing');
  for (const field of ['hash', 'expires_at', 'state', 'owner', 'unknown_since', 'resolve_not_before']) {
    if (!new RegExp(`^\\\\s*${field}\\\\s`, 'm').test(table)) {
      throw new Error(`data_contract.md: content_hashes.${field} is missing`);
    }
  }
  for (const field of ['state', 'owner', 'unknown_since', 'resolve_not_before']) {
    assertContains(dedupSource, `ALTER TABLE content_hashes ADD COLUMN ${field}`, 'dedup-store.ts migration');
  }
  assertContains(dataContract, 'CREATE TABLE unknown_resolutions', 'data_contract.md');
  assertContains(dedupSource, 'CREATE TABLE IF NOT EXISTS unknown_resolutions', 'dedup-store.ts');
  assertContains(dataContract, 'resolve_not_before', 'data_contract.md safety semantics');

  assertContains(apiContract, 'only **200** and **201**', 'api_contract.md POST success policy');
  assertContains(brainClient, 'response.status === 200 || response.status === 201', 'BrainClient POST status policy');
  assertContains(brainClient, "redirect: isReadOnly ? 'follow' : 'error'", 'BrainClient redirect policy');

  execFileSync('git', ['fetch', 'origin', 'main', '--no-tags', '--depth=1'], { stdio: 'inherit' });
  execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { stdio: 'ignore' });

  for (const path of ['CONTRACTS/data_contract.md', 'CONTRACTS/api_contract.md']) {
    const current = path.includes('data_contract') ? dataContract : apiContract;
    const main = execFileSync('git', ['show', `origin/main:${path}`], { encoding: 'utf8' });
    const currentVersion = versionOf(current, path);
    const mainVersion = versionOf(main, `main:${path}`);
    if (current !== main && compareVersions(currentVersion, mainVersion) <= 0) {
      throw new Error(`${path}: branch content differs from Main without a strictly newer Integration contract version (Main ${mainVersion}, Integration ${currentVersion})`);
    }
    if (current === main && currentVersion !== mainVersion) {
      throw new Error(`${path}: identical contract content has inconsistent version metadata`);
    }
    console.log(`Contract baseline: ${path} Main=${mainVersion}, Integration=${currentVersion}`);
  }

  console.log('Integration contract/runtime consistency checks passed.');
  console.log('Main-to-Integration contract differences are forward-versioned; promote implementation and contracts together, never as documentation-only backports.');
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
