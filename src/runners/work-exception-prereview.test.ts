import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcile } from '../core/work.js';
import { NOTE, next, scenario } from './work-exception-prereview.test.fixture.js';

test('an unchanged comparison keeps the checked exception ready for review', async (t) => {
  const { a, c, root, git, commit, checked, observe } = await scenario(t);
  const unchanged = await observe(checked);
  assert.equal(unchanged.seen.exceptionBaseUnproven, undefined);
  assert.equal(unchanged.result.item.stage, 'checks-passed');
  assert.equal(next(unchanged.result.item, unchanged.seen, root).actor, 'verifier');
  assert.deepEqual(unchanged.proofs, [`merge-base --all --end-of-options main ${c}`]);
  git('checkout', '-q', 'main');
  const unrelated = commit('unrelated');
  git('checkout', '-q', 'topic');
  assert.notEqual(unrelated, a);
  assert.equal((await observe(checked)).result.item.stage, 'checks-passed');
});

test('a base that advances along the task branch returns the exception to checks once', async (t) => {
  const { b, c, root, git, checked, observe } = await scenario(t);
  git('update-ref', 'refs/heads/main', b);
  const { seen, result, at } = await observe(checked);
  assert.equal(seen.branchHeadSha, c);
  assert.equal(seen.headIsAncestorOfTrunk, false);
  assert.equal(seen.exceptionBaseUnproven, true);
  assert.equal(result.item.stage, 'in-progress');
  assert.deepEqual(result.changes.map(({ from, to, note }) => ({ from, to, note })), [
    { from: 'checks-passed', to: 'in-progress', note: NOTE },
  ]);
  const owner = next(result.item, seen, root);
  assert.equal(owner.actor, 'owner');
  assert.equal(owner.command, 'svega task run-checks task-1');
  assert.doesNotMatch(owner.action, /review/);
  const again = reconcile(result.item, seen, at);
  assert.equal(again.item, result.item);
  assert.deepEqual(again.changes, []);
});

test('a deleted base is unproven and the task head does not stand in for the trunk', async (t) => {
  const { git, checked, observe } = await scenario(t);
  git('update-ref', '-d', 'refs/heads/main');
  const { seen, result } = await observe(checked, { trunkRef: 'HEAD' });
  assert.equal(seen.headIsAncestorOfTrunk, undefined);
  assert.equal(seen.exceptionBaseUnproven, true);
  assert.equal(result.item.stage, 'in-progress');
});
