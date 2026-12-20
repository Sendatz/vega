import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeScopeDecisionFixture } from './cli-scope-decision.test.fixture.js';
import { workArtifactsDir } from './core/work.js';

test('scope review decisions reject invalid scope arguments and hold tasks after a split review', async (t) => {
  const { fx, run, task, itemAt, commitChange, addTask, keyFor, reviews } = makeScopeDecisionFixture(t);

  await addTask('task-1', 'Change value', 'value changes');
  commitChange(0, 2, 'change');
  const firstGate = await task('run-checks', 'task-1', '--max-diff-lines', '1', '--json');
  const key = keyFor(0);
  assert.match(String(firstGate.kickoff), new RegExp(`--scope-target ${key}`));
  assert.match(String(firstGate.kickoff), /--scope-decision approve/);
  assert.match(String(firstGate.kickoff), /--scope-decision split/);
  assert.match(String(firstGate.kickoff), /without valid scope evidence records no verdict/i);
  assert.match(String(firstGate.kickoff), /commands run and observed results as evidence/i);
  const kickoff = await task('next', '--json') as unknown as Array<{ id: string; command?: string; kickoff?: string }>;
  assert.match(kickoff.find(({ id }) => id === 'task-1')?.kickoff ?? '', new RegExp(`--scope-target ${key}`));
  assert.match(kickoff.find(({ id }) => id === 'task-1')?.command ?? '', new RegExp(`--scope-target ${key}`));

  const before = await reviews();
  const review = (...flags: string[]) => run(['task', 'record-review', 'task-1', '--pass', '--by', 'reader', '--evidence', 'Observed passing assertion', ...flags, '--json']);
  for (const flags of [
    ['--scope-target', '0'.repeat(64), '--scope-decision', 'approve', '--scope-reason', 'Current change'],
    ['--scope-target', key, '--scope-decision', 'split', '--scope-reason', 'Separate behavior'],
    ['--scope-target', key, '--scope-decision', 'approve', '--scope-reason', '  '],
    ['--scope-target', key, '--scope-decision', 'approve', '--scope-reason', 'Current change', '--scope-decision=approve'],
    ['--scope-target', key, '--scope-decision', 'approve', '--scope-reason', 'Current change', '--scope-target', key],
    [],
  ]) {
    const result = await review(...flags);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    assert.equal(itemAt(0).stage, 'checks-passed');
    assert.equal(await reviews(), before);
  }
  const rejected = await run(['work', 'verdict', 'task-1', '--fail', '--by', 'reader', '--evidence', 'Observed passing assertion',
    '--summary', 'Separate behaviors', '--scope-target', key, '--scope-decision', 'split', '--scope-reason', 'Separate validation and display']);
  assert.equal(rejected.code, 0, `${rejected.stdout}\n${rejected.stderr}`);
  const splitDecision = (itemAt(0).history as Array<{ scopeDecision?: { decision: string; reason: string } }>).at(-1)?.scopeDecision;
  assert.equal(splitDecision?.decision, 'split');
  assert.equal(splitDecision?.reason, 'Separate validation and display');
  const heldItem = itemAt(0);
  const heldReviews = await reviews();
  const gateProof = () => readFileSync(join(workArtifactsDir(fx.stateDir(), 'task-1'), 'gate.json'), 'utf8');
  const heldProof = gateProof();
  const held = await run(['task', 'run-checks', 'task-1', '--max-diff-lines', '1', '--json']);
  assert.equal(held.code, 1, `${held.stdout}\n${held.stderr}`);
  assert.match(held.stderr, /held after an independent split review/);
  assert.deepEqual(itemAt(0), heldItem);
  assert.equal(gateProof(), heldProof);
  assert.equal(await reviews(), heldReviews);
});
