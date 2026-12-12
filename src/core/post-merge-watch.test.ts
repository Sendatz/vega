import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePostMergeWatch, type PostMergeCheckRun, type PostMergeWatchInput } from './post-merge-watch.js';

const sha = 'a'.repeat(40);

function inputWith(overrides: Partial<PostMergeWatchInput> = {}): PostMergeWatchInput {
  return { mergeCommitSha: sha, prNumber: 7, branch: 'main', checks: [], ...overrides };
}

function completed(name: string, conclusion: string | null): PostMergeCheckRun {
  return { name, status: 'completed', conclusion };
}

test('reports healthy when every check completed without a failing conclusion', () => {
  const verdict = evaluatePostMergeWatch(inputWith({
    checks: [completed('build', 'success'), completed('docs', 'skipped'), completed('lint', 'neutral')],
  }));
  assert.equal(verdict.status, 'healthy');
  assert.deepEqual(verdict.failedChecks, []);
  assert.equal(verdict.revertBranch, undefined);
  assert.equal(verdict.revertCommand, undefined);
});

test('reports pending when there are no checks', () => {
  const verdict = evaluatePostMergeWatch(inputWith());
  assert.equal(verdict.status, 'pending');
  assert.deepEqual(verdict.failedChecks, []);
});

test('reports pending while a check is in progress', () => {
  const verdict = evaluatePostMergeWatch(inputWith({
    checks: [completed('build', 'success'), { name: 'e2e', status: 'in_progress', conclusion: null }],
  }));
  assert.equal(verdict.status, 'pending');
  assert.deepEqual(verdict.failedChecks, []);
});

test('recommends a revert with sorted unique failed checks even while others are still running', () => {
  const verdict = evaluatePostMergeWatch(inputWith({
    checks: [
      completed('unit', 'failure'),
      completed('e2e', 'timed_out'),
      completed('unit', 'cancelled'),
      completed('deploy', 'action_required'),
      completed('boot', 'startup_failure'),
      completed('build', 'success'),
      { name: 'slow', status: 'queued', conclusion: null },
    ],
  }));
  assert.equal(verdict.status, 'revert-recommended');
  assert.deepEqual(verdict.failedChecks, ['boot', 'deploy', 'e2e', 'unit']);
  assert.equal(verdict.revertBranch, 'svega/revert-pr-7');
  assert.deepEqual(verdict.revertCommand, ['git', 'revert', '--no-edit', sha]);
  assert.match(verdict.summary, /PR #7 on main.*boot, deploy, e2e, unit/);
});

test('accepts 64 character and uppercase commit SHAs', () => {
  for (const mergeCommitSha of ['b'.repeat(64), 'C'.repeat(40)]) {
    assert.equal(evaluatePostMergeWatch(inputWith({ mergeCommitSha })).status, 'pending');
  }
});

test('throws on an invalid mergeCommitSha', () => {
  for (const mergeCommitSha of ['', 'abc123', 'g'.repeat(40), 'a'.repeat(41), `${sha}\n`]) {
    assert.throws(() => evaluatePostMergeWatch(inputWith({ mergeCommitSha })), /mergeCommitSha/);
  }
});

test('throws on an invalid prNumber', () => {
  for (const prNumber of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluatePostMergeWatch(inputWith({ prNumber })), /prNumber/);
  }
});

test('throws on an empty branch', () => {
  for (const branch of ['', '   ']) {
    assert.throws(() => evaluatePostMergeWatch(inputWith({ branch })), /branch/);
  }
});

test('reports pending when a completed check has no conclusion', () => {
  const verdict = evaluatePostMergeWatch(inputWith({ checks: [completed('build', null)] }));
  assert.equal(verdict.status, 'pending');
  assert.deepEqual(verdict.failedChecks, []);
});

test('reports pending when a completed check has an unrecognized conclusion', () => {
  for (const conclusion of ['stale', 'something_new']) {
    const verdict = evaluatePostMergeWatch(inputWith({
      checks: [completed('build', 'success'), completed('lint', conclusion)],
    }));
    assert.equal(verdict.status, 'pending');
    assert.deepEqual(verdict.failedChecks, []);
  }
});

test('stays pending until every expected check is present', () => {
  const expectedChecks = ['check (ubuntu-latest)', 'check (macos-latest)'];
  const ubuntu = completed('check (ubuntu-latest)', 'success');
  const partial = evaluatePostMergeWatch(inputWith({ checks: [ubuntu], expectedChecks }));
  assert.equal(partial.status, 'pending');
  assert.deepEqual(partial.failedChecks, []);
  const full = evaluatePostMergeWatch(inputWith({
    checks: [ubuntu, completed('check (macos-latest)', 'success')],
    expectedChecks,
  }));
  assert.equal(full.status, 'healthy');
});

test('ignores blank expected check names', () => {
  const verdict = evaluatePostMergeWatch(inputWith({
    checks: [completed('build', 'success')],
    expectedChecks: ['', '   '],
  }));
  assert.equal(verdict.status, 'healthy');
});

test('classifies a release-only failure as investigate-release without a revert', () => {
  const verdict = evaluatePostMergeWatch(inputWith({
    expectedChecks: ['build'],
    releaseChecks: ['publish'],
    checks: [completed('build', 'success'), completed('publish', 'failure')],
  }));
  assert.equal(verdict.status, 'investigate-release');
  assert.deepEqual(verdict.failedChecks, ['publish']);
  assert.equal(verdict.revertBranch, undefined);
  assert.equal(verdict.revertCommand, undefined);
});

test('keeps revert-recommended when a non-release check also failed', () => {
  for (const checks of [
    [completed('build', 'failure'), completed('publish', 'failure')],
    [completed('build', 'failure'), completed('publish', 'success')],
    [completed('other', 'timed_out')],
  ]) {
    const verdict = evaluatePostMergeWatch(inputWith({ expectedChecks: ['build'], releaseChecks: ['publish'], checks }));
    assert.equal(verdict.status, 'revert-recommended');
  }
});

test('does not require the release check and rejects overlap with expected checks', () => {
  const absent = evaluatePostMergeWatch(inputWith({
    expectedChecks: ['build'], releaseChecks: ['publish'], checks: [completed('build', 'success')],
  }));
  assert.equal(absent.status, 'healthy');
  assert.throws(
    () => evaluatePostMergeWatch(inputWith({ expectedChecks: ['build'], releaseChecks: ['build'] })),
    /release checks must not also be expected checks: build/,
  );
});

test('release check still pending or healthy outside failure', () => {
  const running = evaluatePostMergeWatch(inputWith({
    releaseChecks: ['publish'],
    checks: [completed('build', 'success'), { name: 'publish', status: 'in_progress', conclusion: null }],
  }));
  assert.equal(running.status, 'pending');
  const done = evaluatePostMergeWatch(inputWith({
    releaseChecks: ['publish'], checks: [completed('build', 'success'), completed('publish', 'success')],
  }));
  assert.equal(done.status, 'healthy');
});
