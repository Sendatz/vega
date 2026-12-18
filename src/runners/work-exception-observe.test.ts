import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { exceptionSummary } from '../core/task-exception-text.js';
import { computeDeltaFingerprint, computeGitPatchId, recordVerdict } from '../core/verdict-ledger.js';
import { appendTaskException } from '../core/work-exception.js';
import { applyGate, applyVerdict, reconcile } from '../core/work.js';
import type {
  ExceptionReceipt, ExceptionTarget, GateReport, VerdictAuthPolicy, VerdictRecord, WorkEvent, WorkItem, WorkObservation,
} from '../types.js';
import { observeWork, runWorkGate } from './work.js';

const CREATED = '2030-01-01T00:00:00.000Z';
const RAN = '2030-01-01T01:00:00.000Z';
const SIGNED = '2030-01-01T02:00:00.000Z';
const BEFORE_SIGNED = '2030-01-01T01:59:59.999Z';
const LATER = '2030-01-01T03:00:00.000Z';
const LAST = '2030-01-01T23:59:59.999Z';
const EXPIRES = '2030-01-02T00:00:00.000Z';
const TREE = 'c'.repeat(40);
const POLICY_HASH = 'e'.repeat(64);
const MISMATCH = 'The task check and the recorded review disagree on the policy exception. Run new checks and a fresh independent review.';
const EXPIRED = 'Policy exception is expired or not yet valid. Run new checks.';

const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] };
const approval = { signedBy: 'root-r', reason: 'Narrowed, upstream.', proof: 'synthetic proof', expiresAt: EXPIRES };

type Reviewed = Extract<WorkItem, { readonly stage: 'review-passed' }>;

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega observe ü '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]): string => {
    const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args];
    const fast = tryExecGitSyncInProcess(root, full);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', full, { cwd: root, encoding: 'utf8' }).trim();
  };
  const commit = (file: string, text: string): string => {
    writeFileSync(join(root, file), text);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const base = commit('base.txt', 'base\n');
  git('checkout', '-qb', 'topic');
  const head = commit('change.txt', 'change\n');
  return { root, base, head, commit };
}

async function scenario(t: TestContext, excepted = true) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(LATER) });
  const repo = repository(t);
  const ledger = mkdtempSync(join(tmpdir(), 'svega observe ledger '));
  t.after(() => rmSync(ledger, { recursive: true, force: true }));
  const { root, base, head } = repo;
  const target: ExceptionTarget = {
    taskId: 'task-1', ownerId: 'ana', baseSha: base, headSha: head, treeSha: TREE, policyHash: POLICY_HASH,
    ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
  };
  const report: GateReport = {
    stack: 'node-ts', worktreeRoot: root, baseSha: base, status: excepted ? 'fail' : 'pass', totalDurationMs: 1,
    checks: [{
      tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc --noEmit', durationMs: 1,
      blocking: [], suppressedBaselineCount: 0,
    }, {
      tool: 'policy', mode: 'baseline-fingerprint', command: 'svega TypeScript policy audit', durationMs: 1,
      suppressedBaselineCount: 0, status: excepted ? 'fail' : 'pass',
      blocking: excepted ? [{
        tool: 'policy', ruleId: target.ruleId, file: target.file, line: 3, column: 7, severity: 'error', message: 'Null.',
      }] : [],
    }],
  };
  const start: WorkItem = {
    id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
    binding: { ownership: 'vega', worktreeRoot: root, branch: 'topic', baseRef: 'main', baseSha: base },
    rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
    history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
  };
  const gate = (item: WorkItem, now: string) => runWorkGate({
    item, headSha: head, baseSha: base, policyHash: POLICY_HASH, now, authPolicy: auth,
    snapshot: async () => TREE, check: async () => report,
    test: async () => ({
      tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test',
      stdout: '', stderr: '', execution: { status: 'success' },
    }),
    testModeName: 'unit',
  });
  let ready: WorkItem = start;
  if (excepted) {
    const failed = applyGate(start, await gate(start, RAN), RAN);
    ready = appendTaskException(failed, exceptionTargetId(target), approval, auth, SIGNED);
  }
  const passed = applyGate(ready, await gate(ready, LATER), LATER);
  assert.ok(passed.stage === 'checks-passed');
  const receipt = passed.gate.exception;
  assert.equal(receipt !== undefined, excepted);
  const input = {
    prRef: 'work:task-1', baseSha: base, headSha: head, patchId: await computeGitPatchId(root, base, head),
    deltaFingerprint: await computeDeltaFingerprint(root, base, head), policyHash: POLICY_HASH, ownerId: 'ana',
    verifierId: 'ben', decision: 'pass' as const, summary: 'Exercised.', liveEvidence: ['synthetic run'],
    gateSummary: passed.gate.summary, gateLoosening: [],
    ...(receipt === undefined ? {} : { exception: receipt }),
  };
  const record = await recordVerdict(join(ledger, 'verdicts.json'), input, auth);
  const reviewed = applyVerdict(passed, {
    decision: 'pass', prRef: record.prRef, verifierId: 'ben', headSha: head, patchId: record.patchId,
    recordedAt: record.recordedAt,
  }, LATER);
  assert.ok(reviewed.stage === 'review-passed');
  const another = async (change: Partial<typeof input> & { readonly exception?: ExceptionReceipt }) =>
    recordVerdict(join(ledger, 'other.json'), { ...input, ...change }, auth);
  return { ...repo, target, passed, reviewed, record, receipt, input, another };
}

function observe(item: WorkItem, ledgerRecord?: VerdictRecord): Promise<WorkObservation> {
  return observeWork({
    item, trunkRef: 'main', skipRemote: true, authPolicy: auth, currentPolicyHash: POLICY_HASH,
    ...(ledgerRecord === undefined ? {} : { ledgerRecord }),
  });
}

async function assertInvalidated(item: Reviewed, record: VerdictRecord | undefined, reason: string, label: string) {
  const seen = await observe(item, record);
  assert.deepEqual(seen.verdictValid, { valid: false, carriedByPatchId: false, reason }, label);
  const next = reconcile(item, seen, LATER);
  assert.equal(next.item.stage, 'in-progress', label);
  assert.deepEqual(next.changes, [{ at: LATER, from: 'review-passed', to: 'in-progress', cause: 'observed', note: reason }], label);
  assert.deepEqual(next.item.history.slice(0, -1), item.history, label);
}

function otherReceipt(receipt: ExceptionReceipt | undefined, target: ExceptionTarget): ExceptionReceipt {
  assert.ok(receipt);
  const item: WorkItem = {
    id: target.taskId, title: 'Sibling', ownerId: 'ana', kind: 'change', stage: 'in-progress',
    binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: target.baseSha },
    rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: RAN,
    lastGate: { headSha: target.headSha, failing: ['policy'], exceptionTarget: target, ranAt: RAN },
    history: [{ at: RAN, from: 'in-progress', to: 'in-progress', cause: 'gate' }],
  };
  const other = appendTaskException(item, exceptionTargetId(target), { ...approval, reason: 'Other.' }, auth, SIGNED)
    .history.at(-1)?.exception;
  assert.ok(other);
  return other;
}

test('a matching exception review stays until the exact expiry', async (t) => {
  const { reviewed, record } = await scenario(t);
  for (const now of [LATER, LAST]) {
    t.mock.timers.setTime(Date.parse(now));
    const seen = await observe(reviewed, record);
    assert.equal(seen.verdictValid?.valid, true, now);
    assert.deepEqual(reconcile(reviewed, seen, now), { item: reviewed, changes: [] });
  }
  t.mock.timers.setTime(Date.parse(EXPIRES));
  await assertInvalidated(reviewed, record, 'Policy exception is expired or lacks current Root authorization.', 'expired');
});

test('a valid review that disagrees on the exception is invalid', async (t) => {
  const { reviewed, record, receipt, target, another } = await scenario(t);
  assert.ok(receipt);
  const changed = otherReceipt(receipt, target);
  const sibling = otherReceipt(receipt, { ...target, taskId: 'task-2' });
  const summaryOf = (entry: ExceptionReceipt) => `tsc:pass, ${exceptionSummary(entry)}, test:unit:pass`;
  await assertInvalidated(reviewed, await another({ exception: changed, gateSummary: summaryOf(changed) }), MISMATCH, 'changed');
  const { exception: _exception, ...regular } = record;
  const plain = { ...regular, gateSummary: 'tsc:pass, policy:pass, test:unit:pass' };
  const { receiptDigest: _digest, recordedAt: _at, ...plainInput } = plain;
  const replaced = await recordVerdict(join(reviewed.binding.worktreeRoot, '.git', 'regular.json'), plainInput, auth);
  await assertInvalidated(reviewed, replaced, MISMATCH, 'regular verdict on the same head');
  await assertInvalidated(reviewed, undefined, MISMATCH, 'no ledger record');
  const gated = (gate: Reviewed['gate']): Reviewed => ({ ...reviewed, gate });
  const { exception: _gate, ...bare } = reviewed.gate;
  await assertInvalidated(gated(bare), record, MISMATCH, 'gate lacks the exception');
  await assertInvalidated(gated({ ...reviewed.gate, summary: 'tsc:pass' }), record, MISMATCH, 'gate summary lacks entry');
  await assertInvalidated(
    gated({ ...reviewed.gate, summary: summaryOf(changed) }), record, MISMATCH, 'gate summary names another receipt',
  );
  await assertInvalidated(
    gated({ ...reviewed.gate, exception: sibling, summary: summaryOf(sibling) }),
    { ...record, exception: sibling, gateSummary: summaryOf(sibling) }, MISMATCH, 'receipt of another task',
  );
});

test('an exception never carries to a moved head', async (t) => {
  const { reviewed, record, commit } = await scenario(t);
  commit('more.txt', 'more\n');
  const seen = await observe(reviewed, record);
  assert.equal(seen.verdictValid?.valid, false);
  assert.equal(reconcile(reviewed, seen, LATER).item.stage, 'in-progress');
});

test('a task without an exception is unchanged', async (t) => {
  const { passed, reviewed, record } = await scenario(t, false);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  const seen = await observe(reviewed, record);
  assert.equal(seen.verdictValid?.valid, true);
  assert.deepEqual(reconcile(reviewed, seen, EXPIRES), { item: reviewed, changes: [] });
  const missing = await observe(reviewed);
  assert.equal(missing.verdictValid, undefined);
  assert.deepEqual(reconcile(reviewed, missing, EXPIRES), { item: reviewed, changes: [] });
  assert.deepEqual(reconcile(passed, await observe(passed), EXPIRES), { item: passed, changes: [] });
});

test('a checks-passed exception goes back to in-progress outside its window', async (t) => {
  const { passed, receipt } = await scenario(t);
  const seen = await observe(passed);
  for (const now of [SIGNED, LAST]) {
    assert.deepEqual(reconcile(passed, seen, now), { item: passed, changes: [] }, now);
  }
  const unseen: WorkObservation = { worktreeExists: false, remote: { available: false, reason: 'skipped' } };
  for (const [now, observation] of [[BEFORE_SIGNED, seen], [EXPIRES, seen], [EXPIRES, unseen]] as const) {
    const next = reconcile(passed, observation, now);
    const event = { at: now, from: 'checks-passed', to: 'in-progress', cause: 'observed', note: EXPIRED } as const;
    assert.equal(next.item.stage, 'in-progress');
    assert.equal('gate' in next.item, false);
    assert.deepEqual(next.changes, [event]);
    assert.deepEqual(next.item.history, [...passed.history, event]);
    assert.ok(next.item.history.some((entry: WorkEvent) => entry.exception?.digest === receipt?.digest));
  }
});

test('expiry does not undo a merge that already happened', async (t) => {
  const { passed } = await scenario(t);
  const merged: readonly WorkObservation[] = [
    { worktreeExists: true, remote: { available: true, pr: { number: 4, state: 'merged', headSha: passed.gate.headSha, ci: 'none' } } },
    { worktreeExists: true, headIsAncestorOfTrunk: true, remote: { available: false, reason: 'skipped' } },
  ];
  for (const seen of merged) {
    const next = reconcile(passed, seen, EXPIRES);
    assert.equal(next.item.stage, 'checks-passed');
    assert.deepEqual(next.changes, []);
  }
});
