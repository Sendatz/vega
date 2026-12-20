import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { runJson, seedLateLinkedRejection } from './cli-review-read.test.fixture.js';

test('late-linked rejected work invalidates standalone PR approvals without calling the PR host', async (t) => {
  const { fx, gh, env, worktree } = await seedLateLinkedRejection(t, ['73']);

  for (const args of [
    ['pr', 'check-review', '--pr', '73'],
    ['verdict', 'check', '--pr', '73'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.valid, false);
    assert.equal(payload.carriedByPatchId, false);
    assert.match(payload.reason ?? '', /already rejected/);
  }

  for (const args of [
    ['pr', 'check-merge', '--pr', '73'],
    ['pr', 'check-merge', '--pr', '73', '--stacked'],
    ['land', 'check', '--pr', '73'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.action, 'blocked-no-verdict');
    assert.match((payload.reasons ?? []).join(' '), /already rejected/);
  }

  for (const args of [
    ['pr', 'merge', '--pr', '73', '--dry-run'],
    ['land', 'merge', '--pr', '73', '--dry-run'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.impact?.action, 'blocked-no-verdict');
    assert.equal(payload.result?.status, 'blocked');
    assert.match(payload.result?.reason ?? '', /already rejected/);
  }
  assert.equal(existsSync(gh.log), false, 'blocked reads must not call the PR host');
});
