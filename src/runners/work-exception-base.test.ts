import assert from 'node:assert/strict';
import test from 'node:test';
import { invalid, scenario } from './work-exception-base.test.fixture.js';

test('an unchanged comparison keeps the exception review, also when the base gains unrelated commits', async (t) => {
  const { git, commit, observe } = await scenario(t);
  const unchanged = await observe('main');
  assert.equal(unchanged.seen.verdictValid?.valid, true);
  assert.equal(unchanged.stage, 'review-passed');
  git('checkout', '-q', 'main');
  commit('unrelated');
  git('checkout', '-q', 'topic');
  const advanced = await observe('main');
  assert.equal(advanced.seen.verdictValid?.valid, true);
  assert.equal(advanced.stage, 'review-passed');
});

test('a bound base that moves the merge base invalidates the review without a head change', async (t) => {
  const { a, b, c, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/release', a);
  git('update-ref', 'refs/heads/main', b);
  const { seen } = await observe('main');
  assert.equal(seen.branchHeadSha, c);
  assert.equal(seen.headIsAncestorOfTrunk, false);
  await invalid(observe('main'), 'base advanced');
  await invalid(observe('release'), 'other trunk at the old base');
});

test('a missing bound base is invalid and neither HEAD nor another trunk replaces it', async (t) => {
  const { a, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/release', a);
  git('update-ref', '-d', 'refs/heads/main');
  await invalid(observe('release'), 'other trunk');
  await invalid(observe('HEAD'), 'own head');
  assert.equal((await observe('HEAD')).seen.headIsAncestorOfTrunk, undefined);
});
