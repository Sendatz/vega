import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExceptionReceipt, ExceptionTarget, GateProof, WorkItem, WorkObservation } from '../types.js';
import { createTaskException } from './task-exception.js';
import { exceptionSummary } from './task-exception-text.js';
import {
  applyGate, applyVerdict, computeWorkMetrics, formatWorkNextText, formatWorkStatusText, nextAction,
} from './work.js';

const CREATED = '2020-01-01T00:00:00.000Z';
const RAN = '2020-01-02T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const WARNING = 'The exception signer cannot review this task, and exception approval alone is not sufficient.';

const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: 'd'.repeat(40),
  policyHash: 'e'.repeat(64), ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
};

const receipt = createTaskException(
  target,
  { signedBy: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof', expiresAt: '2030-01-01T00:00:00.000Z' },
  { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] },
  RAN,
);
const summary = exceptionSummary(receipt);
const hostile: ExceptionReceipt = {
  ...receipt, signedBy: 'root\nr', target: { ...target, file: 'src/a\nb.ts' },
};

const start: WorkItem = {
  id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
  binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
  history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
};

const plainProof: GateProof = {
  headSha: HEAD, treeSha: target.treeSha, baseSha: BASE, policyHash: target.policyHash,
  summary: 'tsc:pass', checks: [{ tool: 'tsc', status: 'pass' }], ranAt: RAN,
};

function excepted(exception: ExceptionReceipt, gateSummary = `tsc:pass, ${exceptionSummary(exception)}`): GateProof {
  return { ...plainProof, summary: gateSummary, checks: [{ tool: 'policy', status: 'exception' }], exception };
}

function checked(gate: GateProof): WorkItem {
  return applyGate(start, { passed: true, proof: gate }, RAN);
}

function reviewed(gate: GateProof): WorkItem {
  return applyVerdict(checked(gate), {
    decision: 'pass', prRef: 'pr-1', verifierId: 'ben', headSha: HEAD, patchId: 'patch', recordedAt: RAN,
  }, RAN);
}

const seen: WorkObservation = {
  worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: true },
};

function status(item: WorkItem, stuck: readonly string[] = []): string {
  return formatWorkStatusText({
    items: [item], observations: { [item.id]: seen }, changes: [], stuck: { [item.id]: stuck }, recurring: [],
    metrics: computeWorkMetrics([item], RAN), remote: { available: true }, legacyFleetOpenCount: 0, now: RAN,
  });
}

function next(item: WorkItem, landingAction?: 'blocked-no-verdict'): string {
  return formatWorkNextText([nextAction({ ...item, pr: 1 }, seen, {
    svegaRoot: '/svega', ...(landingAction === undefined ? {} : { landingAction }),
  })]);
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

function row(text: string): string {
  return text.split('\n')[1] ?? '';
}

test('status marks exceptional checks-passed and review-passed rows with one detail line', () => {
  for (const [item, note] of [
    [checked(excepted(receipt)), /policy exception; waiting for reviewer$/],
    [reviewed(excepted(receipt)), /policy exception$/],
  ] as const) {
    const text = status(item);
    assert.match(row(text), note);
    assert.equal(text.split('\n')[2], `  task-1 ${summary}`);
    assert.equal(text.includes(receipt.signature), false);
  }
});

test('status keeps a stuck note on an exceptional row', () => {
  assert.match(row(status(checked(excepted(receipt)), ['waiting for reviewer 5h'])),
    /policy exception; stuck: waiting for reviewer 5h$/);
});

test('status leaves a normal task unchanged', () => {
  const text = status(checked(plainProof));
  assert.match(row(text), / {2}waiting for reviewer$/);
  assert.doesNotMatch(text, /exception/);
});

test('status keeps newlines inside an exception on one detail line', () => {
  const text = status(checked(excepted(hostile)));
  assert.equal(text.split('\n').length, status(checked(excepted(receipt))).split('\n').length);
  assert.ok(text.includes('src/a\\nb.ts:3:7'));
  assert.ok(text.includes('signedBy "root\\nr"'));
});

test('next warns the requested reviewer without repeating the summary', () => {
  const text = next(checked(excepted(receipt)));
  assert.equal(count(text, WARNING), 1);
  assert.equal(count(text, summary), 1);
  assert.ok(text.includes('svega task record-review task-1 --pass --by <reviewer-id>'));
});

test('next adds the exception detail when the gate summary omits it', () => {
  const text = next(checked(excepted(hostile, 'tsc:pass')));
  assert.ok(text.includes(`\n${exceptionSummary(hostile)}\n`));
});

test('next warns when a review-passed task needs a new reviewer', () => {
  const text = next(reviewed(excepted(receipt)), 'blocked-no-verdict');
  assert.equal(count(text, WARNING), 1);
  assert.equal(count(text, summary), 1);
});

test('next leaves a normal task unchanged', () => {
  assert.doesNotMatch(next(checked(plainProof)), /exception/);
  assert.doesNotMatch(next(reviewed(plainProof), 'blocked-no-verdict'), /exception/);
});
