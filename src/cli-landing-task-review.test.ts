import assert from 'node:assert/strict';
import test from 'node:test';
import { taskReviewBudgetNext } from './cli-landing-guidance.js';

type TaskReviewInput = Parameters<typeof taskReviewBudgetNext>[1];

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TRUNK = 'c'.repeat(40);
const HOME = '/tmp/other home/$(id)';
const taskOnly: TaskReviewInput = {
  budget: { kind: 'blocked', reason: 'Receipt missing.', receiptOnly: true }, mode: 'full', otherBlocker: false,
  prNumber: 42, taskId: 'task-1', displayId: 'task-1', reviewRef: 'work:task-1',
  patch: { baseSha: BASE, headSha: HEAD }, trunkSha: TRUNK,
};

function request(flags: readonly string[] = [], trunk?: string, homeOverride?: string) {
  return {
    flag: (name: string) => flags.includes(name), value: (name: string) => name === 'trunk' ? trunk : undefined,
    ...(homeOverride === undefined ? {} : { homeOverride }),
  };
}

test('a task-only review with a budget receipt block explains how to check the PR review', () => {
  const next = taskReviewBudgetNext(request(), taskOnly);
  assert.ok(next !== undefined);
  assert.ok(next.includes(`run svega pr check-review --pr 42 --base ${BASE} --head ${HEAD}, `));
  assert.match(next, /this exact change with the same owner and the same verifier/u);
  assert.match(next, /If PR #42 has no review, ask that same verifier to record the verified result for the PR\./u);
  assert.match(next, /If anything differs, resolve the difference before continuing\./u);
  assert.match(next, /obtain a current test-budget check for PR #42, then run svega task check-merge task-1$/u);
  assert.doesNotMatch(next, /fresh|record-review|verify-budget|approve|--home|svega (?:task|pr) merge\b/u);
});

test('the repeated task check keeps its mode, a safe trunk and a home reminder', () => {
  const kept = taskReviewBudgetNext(request(['merge-commit'], 'release'), taskOnly);
  assert.ok(kept?.endsWith('then run svega task check-merge task-1 --merge-commit --trunk release'));

  const pinned = taskReviewBudgetNext(request([], 'a$(id)', HOME), taskOnly);
  assert.ok(pinned !== undefined);
  assert.ok(pinned.endsWith(`then run svega task check-merge task-1 --trunk ${TRUNK}`
    + ', adding --home with this run\'s absolute home directory to every svega command'));
  assert.equal(pinned.includes(HOME), false);
  assert.doesNotMatch(pinned, /\$\(/u);
});

test('the stored task ID must match exactly and an unsafe ID never reaches a command', () => {
  const legacy = { ...taskOnly, taskId: 'w1', reviewRef: 'work:w1' };
  assert.ok(taskReviewBudgetNext(request(), legacy)?.endsWith('then run svega task check-merge task-1'));
  assert.equal(taskReviewBudgetNext(request(), { ...legacy, reviewRef: 'work:task-1' }), undefined);

  const id = 'a;$(id)';
  const unsafe = taskReviewBudgetNext(request(), { ...taskOnly, taskId: id, displayId: id, reviewRef: `work:${id}` });
  assert.ok(unsafe !== undefined);
  assert.ok(unsafe.endsWith('then repeat this task merge check'));
  assert.equal(unsafe.includes(id), false);
});

test('other reviews, blockers and modes keep their existing guidance', () => {
  const others: readonly (readonly [string, Partial<TaskReviewInput>])[] = [
    ['no budget block', { budget: undefined }],
    ['valid budget', { budget: { kind: 'valid', budgetCurrent: async () => true } }],
    ['candidate failure', { budget: { kind: 'blocked', reason: 'Candidate unavailable.', receiptOnly: false } }],
    ['stack mode', { mode: 'stack' }],
    ['exception, base mismatch or attempt hold', { otherBlocker: true }],
    ['PR review', { reviewRef: '42' }],
    ['prefixed PR review', { reviewRef: '#42' }],
    ['another task', { reviewRef: 'work:task-2' }],
    ['longer task ID', { reviewRef: 'work:task-10' }],
    ['no PR', { prNumber: 0 }],
    ['invalid PR', { prNumber: Number.NaN }],
    ['fractional PR', { prNumber: 1.5 }],
    ['unresolved base', { patch: { baseSha: 'main', headSha: HEAD } }],
    ['unresolved head', { patch: { baseSha: BASE, headSha: 'a$(id)' } }],
  ];
  for (const [name, change] of others) {
    assert.equal(taskReviewBudgetNext(request(), { ...taskOnly, ...change }), undefined, name);
  }
  for (const flag of ['risk-auto', 'auto-merge', 'merge-queue']) {
    assert.equal(taskReviewBudgetNext(request([flag]), taskOnly), undefined, flag);
  }
});
