import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const integrationBranch = 'integration/pr1-pr2-pr3-pr4-aligned-2026-11-13';

function pushBranches(workflowPath: string): string[] {
  const source = readFileSync(workflowPath, 'utf8');
  const pushBlock = source.match(/^  push:\r?\n    branches:\r?\n((?:      - .+\r?\n)+)/m);
  return pushBlock
    ? [...pushBlock[1].matchAll(/^      - (.+)$/gm)].map((match) => match[1])
    : [];
}

describe('Integration branch CI triggers', () => {
  it('runs the full quality and audit workflow on every Integration push', () => {
    const branches = pushBranches('.github/workflows/ci.yml');
    expect(branches).toContain(integrationBranch);
  });

  it('runs the real Backend contract workflow on every Integration push', () => {
    const branches = pushBranches('.github/workflows/backend-contract-integration.yml');
    expect(branches).toContain(integrationBranch);
  });
});
