import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  firstDivergence, makeTaskFixture, predicted, projectAll, quintTraceRun, type ModelState, type Step,
} from './cli-model-trace.test.fixture.js';

const changePredicted: readonly Step<ModelState>[] = [
  { action: 'init', state: { stage: 'created', headSha: 0, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 1, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
];

async function traceFirstCommit(t: test.TestContext, kind: '--change' | '--bug') {
  const fx = await makeTaskFixture(t, { checkGhProjection: kind === '--change' });
  await fx.svega('task', 'add', 'Total counts items', kind, '--owner', 'implementer');
  await fx.observe('init');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  return fx.trace;
}

test('the Quint trace run states the same predictions as the saved task trace', () => {
  const spec = readFileSync(new URL('../formal/task-lifecycle.qnt', import.meta.url), 'utf8');
  const run = spec.split('\n\n').find((block) => block.startsWith('  run svegaCliTraceTest ='));

  assert.equal(run, quintTraceRun(predicted));
});

test('a planned change follows the lifecycle model from creation to its first commit', async (t) => {
  const trace = await traceFirstCommit(t, '--change');

  assert.deepEqual(firstDivergence(projectAll(changePredicted), trace), undefined);
});

test('a bug fix cannot take the planned change shortcut to its first commit', async (t) => {
  const trace = await traceFirstCommit(t, '--bug');

  assert.deepEqual(firstDivergence(projectAll(changePredicted), trace), {
    index: 1,
    action: 'commitChange',
    expected: { stage: 'in-progress', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0, mergeAllowed: false },
    actual: { stage: 'created', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0, mergeAllowed: false },
  });
});
