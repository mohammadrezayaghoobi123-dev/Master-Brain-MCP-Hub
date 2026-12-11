import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

function fail(message) {
  console.error('::error::' + message);
  process.exitCode = 1;
}

function versionOf(content, label) {
  const match = /^\*\*Version:\*\*\s+(\d+\.\d+\.\d+)/m.exec(content);
  if (!match) throw new Error(label + ': missing semantic contract version');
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
  if (!content.includes(needle)) throw new Error(label + ': missing required contract/runtime marker: ' + needle);
}

function tableBody(source, tableName, label) {
  const match = new RegExp('CREATE TABLE(?: IF NOT EXISTS)?\\s+' + tableName + '\\s*\\(([\\s\\S]*?)\\);', 'i').exec(source);
  if (!match) throw new Error(label + ': CREATE TABLE ' + tableName + ' block missing');
  return match[1];
}

function splitSqlColumns(body) {
  return body.split(',').map((line) => line.replace(/--.*$/gm, '').trim()).filter(Boolean);
}

function normalizeColumnDefinition(definition) {
  return definition.replace(/\s+/g, ' ').trim().toUpperCase();
}

function contractColumns(contract, tableName) {
  const body = tableBody(contract, tableName, 'data_contract.md');
  const columns = new Map();
  for (const definition of splitSqlColumns(body)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(definition);
    if (!match) throw new Error('data_contract.md: unsupported or malformed column declaration: ' + definition);
    if (columns.has(match[1])) throw new Error('data_contract.md: duplicate column ' + match[1]);
    columns.set(match[1], normalizeColumnDefinition(match[2]));
  }
  return columns;
}

function runtimeColumns(source, tableName) {
  const body = tableBody(source, tableName, 'dedup-store.ts');
  const columns = new Map();
  for (const definition of splitSqlColumns(body)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(definition);
    if (!match) throw new Error('dedup-store.ts: malformed base column declaration: ' + definition);
    columns.set(match[1], normalizeColumnDefinition(match[2]));
  }
  if (tableName === 'content_hashes') {
    const migrations = [...source.matchAll(/^\s*(["'])ALTER TABLE content_hashes ADD COLUMN (.*?)\1,?$/gm)];
    for (const migration of migrations) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(migration[2].trim());
      if (!match) throw new Error('dedup-store.ts: malformed additive migration: ' + migration[2]);
      if (columns.has(match[1])) throw new Error('dedup-store.ts: duplicate runtime column: ' + match[1]);
      columns.set(match[1], normalizeColumnDefinition(match[2]));
    }
  }
  return columns;
}

function assertSchemaMatches(contract, runtime, tableName) {
  const expected = contractColumns(contract, tableName);
  const actual = runtimeColumns(runtime, tableName);
  if (expected.size !== actual.size) {
    throw new Error(tableName + ': contract/runtime column count differs (contract=' + expected.size + ', runtime=' + actual.size + ')');
  }
  for (const [name, declaration] of expected) {
    if (!actual.has(name)) throw new Error(tableName + ': runtime column missing: ' + name);
    if (actual.get(name) !== declaration) {
      throw new Error(tableName + '.' + name + ': contract/runtime declaration mismatch (contract="' + declaration + '", runtime="' + actual.get(name) + '")');
    }
  }
}

function assertSchemaMutationRejected(contract, runtime, column, mutation) {
  const lines = runtime.split('\\n');
  const migrationPattern = /^(\\s*)(["'])ALTER TABLE content_hashes ADD COLUMN ([A-Za-z_][A-Za-z0-9_]*)\\s+([^"']+)\\2(,?)\\s*$/;
  const index = lines.findIndex((line) => {
    const match = migrationPattern.exec(line);
    return match?.[3] === column;
  });
  if (index === -1) throw new Error('schema mutation probe could not locate content_hashes.' + column);

  const match = migrationPattern.exec(lines[index]);
  lines[index] = match[1] + match[2] + 'ALTER TABLE content_hashes ADD COLUMN ' + column + ' ' + mutation + match[2] + match[5];
  const altered = lines.join('\\n');

  try {
    assertSchemaMatches(contract, altered, 'content_hashes');
  } catch (error) {
    const expected = 'content_hashes.' + column + ': contract/runtime declaration mismatch';
    if (error instanceof Error && error.message.startsWith(expected)) return;
    throw new Error('schema mutation probe failed for an unrelated reason: ' + (error instanceof Error ? error.message : String(error)));
  }
  throw new Error('schema mutation probe was not rejected by declaration comparison: ' + mutation);
}

function verifySchemaCheckerSensitivity(contract, runtime) {
  assertSchemaMutationRejected(contract, runtime, 'resolve_not_before', 'resolve_not_before TEXT');
  assertSchemaMutationRejected(contract, runtime, 'resolve_not_before', 'resolve_not_before INTEGER NOT NULL');
  assertSchemaMutationRejected(contract, runtime, 'state', "state TEXT NOT NULL DEFAULT 'pending'");
}

async function main() {
  const [dataContract, apiContract, dedupSource, brainClient] = await Promise.all([
    readFile('CONTRACTS/data_contract.md', 'utf8'),
    readFile('CONTRACTS/api_contract.md', 'utf8'),
    readFile('src/lib/dedup-store.ts', 'utf8'),
    readFile('src/brain/client.ts', 'utf8'),
  ]);

  assertSchemaMatches(dataContract, dedupSource, 'content_hashes');
  assertSchemaMatches(dataContract, dedupSource, 'unknown_resolutions');
  verifySchemaCheckerSensitivity(dataContract, dedupSource);
  assertContains(dataContract, 'resolve_not_before', 'data_contract.md safety semantics');

  assertContains(apiContract, 'only **200** and **201**', 'api_contract.md POST success policy');
  assertContains(brainClient, 'response.status === 200 || response.status === 201', 'BrainClient POST status policy');
  assertContains(brainClient, "redirect: isReadOnly ? 'follow' : 'error'", 'BrainClient redirect policy');

  execFileSync('git', ['fetch', 'origin', 'main', '--no-tags'], { stdio: 'inherit' });
  execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { stdio: 'ignore' });

  for (const path of ['CONTRACTS/data_contract.md', 'CONTRACTS/api_contract.md']) {
    const current = path.includes('data_contract') ? dataContract : apiContract;
    const main = execFileSync('git', ['show', 'origin/main:' + path], { encoding: 'utf8' });
    const currentVersion = versionOf(current, path);
    const mainVersion = versionOf(main, 'main:' + path);
    if (current !== main && compareVersions(currentVersion, mainVersion) <= 0) {
      throw new Error(path + ': branch content differs from Main without a strictly newer Integration contract version (Main ' + mainVersion + ', Integration ' + currentVersion + ')');
    }
    if (current === main && currentVersion !== mainVersion) {
      throw new Error(path + ': identical contract content has inconsistent version metadata');
    }
    console.log('Contract baseline: ' + path + ' Main=' + mainVersion + ', Integration=' + currentVersion);
  }

  console.log('Integration contract/runtime consistency checks passed.');
  console.log('Main-to-Integration contract differences are forward-versioned; promote implementation and contracts together, never as documentation-only backports.');
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
