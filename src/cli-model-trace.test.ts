import assert from 'node:assert/strict';
import test from 'node:test';
import {
  breakFrom, firstDivergence, makeTaskFixture,
} from './cli-model-trace.test.fixture.js';

test('saved task states follow the lifecycle model through failed review, retry, pass and a stale head', async (t) => {
  const fx = await makeTaskFixture(t);

  await fx.svega('task', 'add', 'Total counts items', '--bug', '--owner', 'implementer');
  await fx.observe('init');
  await fx.svega('task', 'reproduce', 'task-1', '--', process.execPath, '--test', 'total.test.js');
  await fx.observe('recordRepro');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  await fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--fail', '--by', 'reviewer', '--evidence', 'empty list untested');
  await fx.observe('recordReviewFail(2)');

  fx.commit('total.test.js', [
    "const assert = require('node:assert/strict');",
    "const { total } = require('./total.js');",
    "require('node:test')('sums item prices', () => assert.equal(total([2, 3]), 5));",
    "require('node:test')('an empty list totals zero', () => assert.equal(total([]), 0));",
    '',
  ].join('\n'));
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  await fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'empty list returns 0');
  await fx.observe('recordReviewPass(2)');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, { price }) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');

  assert.deepEqual(firstDivergence(breakFrom(0, {}), fx.trace), undefined);

  const reviewSurvivesCommit = firstDivergence(breakFrom(8, { stage: 'review-passed' }), fx.trace);
  assert.deepEqual(reviewSurvivesCommit, {
    index: 8,
    action: 'commitChange',
    expected: { stage: 'review-passed', head: 3, checkedHead: 2, reviewedHead: 2, failedVerdicts: 1, mergeAllowed: false },
    actual: { stage: 'in-progress', head: 3, checkedHead: null, reviewedHead: null, failedVerdicts: 1, mergeAllowed: false },
  });

  const permissionNotGranted = firstDivergence(breakFrom(7, { protectedMergeAllowed: false }), fx.trace);
  assert.equal(permissionNotGranted?.index, 7);
  assert.equal(permissionNotGranted?.action, 'recordReviewPass(2)');

  const permissionSurvivesCommit = firstDivergence(breakFrom(8, { protectedMergeAllowed: true }), fx.trace);
  assert.equal(permissionSurvivesCommit?.index, 8);
  assert.equal(permissionSurvivesCommit?.action, 'commitChange');

  const failureNotCounted = firstDivergence(breakFrom(4, { failedVerdicts: 0 }), fx.trace);
  assert.equal(failureNotCounted?.index, 4);
  assert.equal(failureNotCounted?.action, 'recordReviewFail(2)');
});
