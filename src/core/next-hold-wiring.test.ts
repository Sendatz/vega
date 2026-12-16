import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkItem, WorkNext, WorkObservation } from '../types.js';
import { nextActionAfterImpact } from './next-hold.js';
import { formatWorkNextText, nextAction, type NextContext } from './work.js';

const HEAD = '9a634e02c88ca51772e91ae91909e518a09ad4a1';
const BASE = '58bdf6bbea9e24b1d331f51770d7b554cf4013f0';
const TRUNK_ERROR = 'Could not resolve trunk. Specify an explicit ref.';

const reviewed: Extract<WorkItem, { readonly stage: 'review-passed' }> = {
  id: 'task-1',
  title: 'Correct constant',
  contract: 'Return 42',
  ownerId: 'example-implementer',
  binding: { ownership: 'vega', worktreeRoot: 'worktrees/task-1', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: BASE },
  pr: 42,
  rebases: 0,
  failedVerdicts: 0,
  reproAttempts: 0,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:03.000Z',
  history: [],
  kind: 'change',
  stage: 'review-passed',
  gate: {
    headSha: HEAD, treeSha: 'f'.repeat(40), baseSha: BASE, policyHash: 'b'.repeat(64),
    summary: 'js-syntax:pass', checks: [{ tool: 'js-syntax', status: 'pass' }], ranAt: '2026-12-15T00:00:02.000Z',
  },
  verdict: {
    prRef: 'work:task-1', verifierId: 'test-reviewer', decision: 'pass', headSha: HEAD,
    patchId: 'c'.repeat(40), recordedAt: '2026-12-15T00:00:03.000Z',
  },
};

const seen: WorkObservation = { worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: true } };
const context: NextContext = Object.freeze({ svegaRoot: 'svega-root', trunkRef: 'refs/heads/main' });

const held: WorkNext = {
  id: 'task-1',
  title: 'Correct constant',
  stage: 'review-passed',
  stageLabel: 'Independent review passed',
  actor: 'none',
  action: `hold merge: trunk impact could not be computed (${TRUNK_ERROR})`,
};

test('W1 no evaluation gives the plain next action (the merge suggestion today)', () => {
  const result = nextActionAfterImpact(reviewed, seen, context, undefined);
  assert.deepStrictEqual(result, nextAction(reviewed, seen, context));
  assert.equal(result.command, 'svega task check-merge task-1');
  assert.match(result.action, /required CI verdict was not supplied/);
});

test('W1 an explicit merge impact with passed required CI offers the merge', () => {
  const result = nextActionAfterImpact(reviewed, seen, {
    ...context,
    requiredCi: { status: 'passed', checks: [{ name: 'check', state: 'passed' }] },
  }, { action: 'merge' });
  assert.equal(result.actor, 'lander');
  assert.equal(result.command, 'svega task merge task-1');
});

for (const action of ['merge', 'rebase-required', 'check-merge-result', 'blocked-no-verdict'] as const) {
  test(`W2 an evaluated impact "${action}" is passed on as the landing action`, () => {
    assert.deepStrictEqual(
      nextActionAfterImpact(reviewed, seen, context, { action }),
      nextAction(reviewed, seen, { ...context, landingAction: action }),
    );
  });
}

test('W3 a failed evaluation holds the merge with the reason and no command', () => {
  assert.deepStrictEqual(nextActionAfterImpact(reviewed, seen, context, { error: new Error(TRUNK_ERROR) }), held);
});

test('W4 a failed evaluation with an undefined error is still held', () => {
  assert.deepStrictEqual(nextActionAfterImpact(reviewed, seen, context, { error: undefined }), {
    ...held, action: 'hold merge: trunk impact could not be computed (undefined)',
  });
});

test('W4 a failed evaluation overrides an earlier successful merge clearance', () => {
  assert.deepStrictEqual(nextActionAfterImpact(reviewed, seen, {
    ...context,
    landingAction: 'merge',
    requiredCi: { status: 'passed', checks: [{ name: 'check', state: 'passed' }] },
  }, { error: new Error(TRUNK_ERROR) }), held);
});

test('W5 a failed evaluation does not change a suggestion that is not a merge (landing already pending)', () => {
  const pending: WorkItem = { ...reviewed, landingPending: { status: 'queued', at: '2026-12-15T00:00:04.000Z' } };
  assert.deepStrictEqual(
    nextActionAfterImpact(pending, seen, context, { error: new Error(TRUNK_ERROR) }),
    nextAction(pending, seen, context),
  );
});

test('W6 a failed evaluation does not change a suggestion that is not a merge (no pull request yet)', () => {
  const { pr: _pr, ...withoutPr } = reviewed;
  const result = nextActionAfterImpact(withoutPr, seen, context, { error: new Error(TRUNK_ERROR) });
  assert.deepStrictEqual(result, nextAction(withoutPr, seen, context));
  assert.equal(result.command, 'gh pr create --head svega/task-1');
});

test('W7 the text keeps the other task and points "next" at its command, not at a merge', () => {
  const other: WorkNext = {
    id: 'task-2', title: 'Second task', stage: 'in-progress', stageLabel: 'In progress', actor: 'owner',
    action: 'run checks on task-2', command: 'svega task run-checks task-2',
  };
  const text = formatWorkNextText([nextActionAfterImpact(reviewed, seen, context, { error: new Error(TRUNK_ERROR) }), other]);
  assert.equal(text, [
    'task-1  Correct constant [Independent review passed] none',
    `  hold merge: trunk impact could not be computed (${TRUNK_ERROR})`,
    '',
    'task-2  Second task [In progress] owner',
    '  run checks on task-2',
    '  svega task run-checks task-2',
    '',
    'next: svega task run-checks task-2',
  ].join('\n'));
});

test('W8 a held merge alone points "next" at task status', () => {
  const text = formatWorkNextText([nextActionAfterImpact(reviewed, seen, context, { error: new Error(TRUNK_ERROR) })]);
  assert.equal(text.split('\n').at(-1), 'next: svega task status');
});

test('W9 a blocked review outcome keeps its record-review fallback', () => {
  const result = nextActionAfterImpact(reviewed, seen, context, { action: 'blocked-no-verdict' });
  assert.equal(result.actor, 'verifier');
  assert.equal(result.command, undefined);
  assert.match(result.action, /fresh independent review/);
});
