import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFixtureGit } from './git-setup.test.fixture.js';
import { execGit } from './git.js';
import { evaluateTrunkImpact, executeSafeLanding, type LandingExecutor } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';
import { detectGateLoosening } from './verdict-ledger.js';
import { diverged, fixture } from './verdict-landing.test.fixture.js';

test('pins the assessed head and refuses a remote change after trunk impact evaluation', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  const impact = await evaluateTrunkImpact(input);
  for (const [headRefOid, baseRefOid, expected] of [
    [input.headRef, input.trunkRef, 'merged'],
    ['new-head', input.trunkRef, 'blocked'],
    [input.headRef, 'new-base', 'blocked'],
  ]) {
    const merges: string[][] = [];
    const executor: LandingExecutor = async (command, args) => {
      assert.equal(command, 'gh');
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'main', trunk: input.trunkRef, head: input.headRef,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        return { stdout: JSON.stringify({
          defaultBranchRef: { name: 'main', target: { oid: baseRefOid } }, nameWithOwner: 'owner/repo',
        }) };
      }
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', input.headRef]);
        merges.push([...args]);
        return { stdout: '' };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        baseRefName: 'main', headRefOid, baseRefOid, mergeCommit: { oid: 'd'.repeat(40) },
        state: merges.length === 0 ? 'OPEN' : 'MERGED',
        mergedAt: merges.length === 0 ? null : '2026-10-01T12:00:00Z',
      }) };
    };
    const outcome = await executeSafeLanding({ repoRoot: input.worktreeRoot, prNumber: 42, mode: 'full', impact, executor });
    assert.equal(outcome.status, expected);
    if (expected === 'merged') {
      assert.deepEqual(merges, [['pr', 'merge', '42', '--squash', '--match-head-commit', input.headRef]]);
    } else {
      assert.deepEqual(merges, []);
    }
  }
});

test('detects weakening a different rule while re-enabling another', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'svega-pack.json': '{"checks":[{"id":"optional","disabled":true},{"id":"release","required":true}]}',
  });
  await commit({
    'svega-pack.json': '{"checks":[{"id":"optional"},{"id":"release","disabled":true}]}',
  });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'policy-weakened');
  assert.match(finding?.detail ?? '', /release.*disabled.*release.*required/);
});

test('treats a trunk gitlink as an impact path without reading it as a caller', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  execFixtureGit(input.worktreeRoot, ['update-index', '--add', '--cacheinfo', '160000,' + '1'.repeat(40) + ',vendor/lib']);
  await execGit(input.worktreeRoot, ['commit', '-m', 'update gitlink']);
  const impact = await evaluateTrunkImpact({ ...input, trunkRef: 'HEAD' });
  assert.equal(impact.action, 'merge');
  assert.deepEqual(impact.callerFilesChanged, []);
});

test('accepts an equivalent test case moved between retained test files', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'a.test.ts': "test('stable', () => {});\nit('relocated', () => {});\n",
    'b.test.ts': "test('existing', () => {});\n",
  });
  await commit({
    'a.test.ts': "test('stable', () => {});\n",
    'b.test.ts': 'test("existing", () => {});\ntest("relocated", () => {});\n',
  });
  assert.deepEqual(await detectGateLoosening(repo, base), []);
});
