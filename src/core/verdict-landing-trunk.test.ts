import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFixtureGit } from './git-setup.test.fixture.js';
import { execGit } from './git.js';
import { evaluateTrunkImpact } from './landing.js';
import { computeGitPatchId } from './verdict-ledger.js';
import { diverged } from './verdict-landing.test.fixture.js';

test('requires rebase when trunk changes CI with no file overlap', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, {
    '.github/workflows/check.yml': 'jobs: {}\n',
  });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'rebase-required');
  assert.deepEqual(impact.overlappingFiles, []);
  assert.match(impact.reasons.join(' '), /\.github\/workflows\/check\.yml/);
  assert.equal((await evaluateTrunkImpact({ ...input, rebasedCount: 2 })).action, 'hold-third-rebase');
});

test('checks the merge result for lockfiles without requiring a third rebase', async (t) => {
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].map((name) => 'nested/' + name);
  const contents = (value: string) => Object.fromEntries(lockfiles.map((name) => [name, value]));
  const input = await diverged(t, contents('feature'), contents('trunk'), contents('base'));
  const impact = await evaluateTrunkImpact({ ...input, rebasedCount: 2 });
  assert.equal(impact.action, 'check-merge-result');
  assert.equal(impact.lockfileChangedOnBoth, true);
  assert.deepEqual(impact.overlappingFiles, [...lockfiles].sort());
});

test('checks the merge result for changed callers in the trunk snapshot', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, {
    'caller.ts': "import { value } from './lib.js';\nexport default value;",
    'dynamic.cjs': "const lib = require('./lib');\nmodule.exports = lib;",
    'unrelated.ts': "export const library = 'library';\n",
    'removed.ts': null,
  }, { 'lib.ts': 'export const value = 1;\n', 'removed.ts': "import './lib';\n" });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'check-merge-result');
  assert.equal(impact.lockfileChangedOnBoth, false);
  assert.deepEqual(impact.callerFilesChanged, ['caller.ts', 'dynamic.cjs']);
});

test('blocks landing after a committed code edit changes the verified patch', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  execFixtureGit(input.worktreeRoot, ['checkout', 'feature']);
  await writeFile(join(input.worktreeRoot, 'lib.ts'), 'export const value = 3;\n');
  await execGit(input.worktreeRoot, ['commit', '-am', 'edit verified patch']);
  const currentHeadSha = (await execGit(input.worktreeRoot, ['rev-parse', 'HEAD'])).trim();
  const currentPatchId = await computeGitPatchId(input.worktreeRoot, input.baseRef);
  const result = await evaluateTrunkImpact({ ...input, headRef: 'HEAD', currentHeadSha, currentPatchId });
  assert.equal(result.action, 'blocked-no-verdict');
  assert.equal(result.carriedByPatchId, false);
  assert.match(result.reasons.join(' '), /patch changed/i);
});
