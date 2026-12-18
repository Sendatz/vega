import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const reproScript = "require('node:test')('value exists',async()=>{const {value}=await import('./example.js');require('node:assert/strict').ok(value>0);});";

test('scope review decisions reach the task ledger only after current scope validation', async (t) => {
  const fx = makeFixture(t, { 'example.js': 'export const value = 1;\n' });
  const { run, git } = fx;
  const task = async (...args: string[]) => {
    const result = await run(['task', ...args]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const storePath = () => defaultWorkStorePath(fx.stateDir());
  const itemAt = (index: number) => JSON.parse(readFileSync(storePath(), 'utf8')).items[index] as Record<string, unknown>;
  const worktreeOf = (index: number) => (itemAt(index).binding as { worktreeRoot: string }).worktreeRoot;
  const commitChange = (index: number, value: number, message: string) => {
    const worktree = worktreeOf(index);
    writeFileSync(join(worktree, 'example.js'), `export const value = ${value};\n`);
    if (tryCommitAllLooseSync(worktree, { message }) === undefined) {
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', message);
    }
  };
  const addTask = async (id: string, title: string, expected: string) => {
    await task('add', title, '--change', '--expected-result', expected, '--owner', 'maker', '--json');
    await task('reproduce', id, '--accept-passing-base', '--json', '--', process.execPath, '-e', reproScript);
  };
  const keyFor = (index: number) => {
    const current = itemAt(index);
    const gate = current.gate as Record<string, unknown>;
    return createHash('sha256').update(JSON.stringify([
      current.id, current.ownerId, gate.baseSha, gate.headSha, gate.policyHash, 1, 2, gate.ranAt,
    ])).digest('hex');
  };
  const reviews = async () => {
    const result = await run(['pr', 'list-reviews', '--json']);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };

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

  await addTask('task-2', 'Change value again', 'value changes again');
  commitChange(1, 4, 'another change');
  const nextFirstGate = await task('run-checks', 'task-2', '--max-diff-lines', '1', '--json');
  const nextKey = keyFor(1);
  assert.notEqual(nextKey, key);
  assert.match(String(nextFirstGate.kickoff), new RegExp(`--scope-target ${nextKey}`));
  const approved = await run(['task', 'record-review', 'task-2', '--pass-with-notes', '--by', 'reader', '--evidence', 'Observed passing assertion',
    '--scope-target', nextKey, '--scope-decision', 'approve', '--scope-reason', 'Only one testable change', '--json']);
  assert.equal(approved.code, 0, `${approved.stdout}\n${approved.stderr}`);
  const decision = (itemAt(1).history as Array<{ scopeDecision?: { decision: string; reason: string; verifierId: string; target: { taskId: string } } }>).at(-1)?.scopeDecision;
  assert.equal(decision?.verifierId, 'reader');
  assert.equal(decision?.decision, 'approve');
  assert.equal(decision?.reason, 'Only one testable change');
  assert.equal(decision?.target.taskId, 'task-2');

  await addTask('task-3', 'Small change', 'value changes slightly');
  commitChange(2, 3, 'small change');
  await task('run-checks', 'task-3', '--max-diff-lines', '100', '--json');
  const beforeLegacyReview = await reviews();
  const extraScope = await run(['task', 'record-review', 'task-3', '--pass', '--by', 'reader', '--evidence', 'Observed passing assertion',
    '--scope-target', '0'.repeat(64), '--scope-decision', 'approve', '--scope-reason', 'One coherent change', '--json']);
  assert.equal(extraScope.code, 1);
  assert.equal(itemAt(2).stage, 'checks-passed');
  assert.equal(await reviews(), beforeLegacyReview);
  const legacyReview = await run(['task', 'record-review', 'task-3', '--pass', '--by', 'reader', '--evidence', 'Observed passing assertion', '--json']);
  assert.equal(legacyReview.code, 0, `${legacyReview.stdout}\n${legacyReview.stderr}`);
});
