import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACT_PATHS = [
  'CONTRACTS/data_contract.md',
  'CONTRACTS/api_contract.md',
];

export function assertProjectOwnerApproval(content, label) {
  if (/pending explicit project-owner approval|not approved for merge or deployment|proposed in a Draft PR/i.test(content)) {
    throw new Error(label + ': contract still declares approval pending or proposal-only status');
  }
  const approvalMarker = /^\*\*Project-owner approval:\*\*\s*APPROVED\s*$/im;
  if (!approvalMarker.test(content)) {
    throw new Error(label + ': changed contract requires an explicit Project-owner approval marker');
  }
}

export function changedContractPaths() {
  const output = execFileSync('git', [
    'diff', '--name-only', 'origin/main...HEAD', '--', ...CONTRACT_PATHS,
  ], { encoding: 'utf8' });
  return output.split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
}

export function verifyChangedContracts() {
  const changed = changedContractPaths();
  const failures = [];
  for (const path of changed) {
    try {
      assertProjectOwnerApproval(readFileSync(path, 'utf8'), path);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join('\n'));
  console.log(changed.length
    ? 'All changed Hub contracts carry explicit project-owner approval.'
    : 'No Hub contract changes require project-owner approval in this revision.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    verifyChangedContracts();
  } catch (error) {
    console.error('::error::' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
