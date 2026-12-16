import assert from 'node:assert/strict';
import test from 'node:test';
import type { GateFinding, GateReport, RatchetedCheckResult } from '../types.js';
import {
  exceptionTargetId, isExceptionTarget, taskExceptionTarget,
  type ExceptionBinding, type ExceptionTarget,
} from './task-exception-target.js';

const binding: ExceptionBinding = {
  taskId: 'task-753', ownerId: 'owner-a', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  treeSha: 'c'.repeat(40), policyHash: 'd'.repeat(64),
};
const finding: GateFinding = {
  tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/日本 語/value.ts',
  line: 3, column: 9, severity: 'error', message: 'Check for null.',
};
const policy: RatchetedCheckResult = {
  tool: 'policy', mode: 'baseline-fingerprint', status: 'fail', command: 'svega TypeScript policy audit',
  durationMs: 1, blocking: [finding], suppressedBaselineCount: 0,
};
const other: RatchetedCheckResult = {
  tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc --noEmit',
  durationMs: 1, blocking: [], suppressedBaselineCount: 0,
};
const report: GateReport = {
  stack: 'node-ts', worktreeRoot: '/repo', baseSha: binding.baseSha, status: 'fail',
  checks: [other, policy], totalDurationMs: 2,
};
const target: ExceptionTarget = {
  ...binding, ruleId: 'ts/no-non-null-assertion', file: finding.file, line: 3, column: 9,
};

function withFinding(change: Partial<GateFinding>): GateReport {
  return { ...report, checks: [other, { ...policy, blocking: [{ ...finding, ...change }] }] };
}

function withPolicy(change: Partial<RatchetedCheckResult>): GateReport {
  return { ...report, checks: [other, { ...policy, ...change }] };
}

function withOther(change: Partial<RatchetedCheckResult>): GateReport {
  return { ...report, checks: [{ ...other, ...change }, policy] };
}

function model(blocking: boolean): NonNullable<GateReport['models']>[number] {
  return {
    id: 'm', origin: { source: 'repository', root: '/repo' }, policy: blocking ? 'required' : 'advisory', blocking, solverStatus: 'fail',
    mutantStatus: 'not-run', witnessStatus: 'not-run', driftStatus: 'current', durationMs: 1,
  };
}

test('identifies the single eligible policy finding', () => {
  assert.deepEqual(taskExceptionTarget(binding, report), target);
  assert.deepEqual(taskExceptionTarget(binding, { ...report, models: [model(false)] }), target);
  assert.deepEqual(taskExceptionTarget(binding, withOther({ status: 'skip' })), target);
});

test('accepts 64 character git ids', () => {
  const long = { ...binding, baseSha: 'a'.repeat(64), headSha: 'b'.repeat(64), treeSha: 'c'.repeat(64) };
  assert.equal(taskExceptionTarget(long, { ...report, baseSha: long.baseSha })?.baseSha, long.baseSha);
});

test('copies only the named binding fields', () => {
  const extra = { ...binding, strict: true };
  assert.deepEqual(taskExceptionTarget(extra, report), target);
});

test('rejects an invalid binding', () => {
  const changes: Partial<ExceptionBinding>[] = [
    { taskId: 'task-0' }, { taskId: 'task-01' }, { taskId: ' task-1' }, { taskId: 'TASK-1' },
    { taskId: 'task-9007199254740992' }, { ownerId: '' }, { ownerId: ' owner' }, { ownerId: 'owner\n' },
    { headSha: 'B'.repeat(40) }, { headSha: 'b'.repeat(39) }, { headSha: 'b'.repeat(64) },
    { treeSha: 'c'.repeat(64) }, { treeSha: 'g'.repeat(40) }, { policyHash: 'd'.repeat(40) },
    { policyHash: 'D'.repeat(64) }, { baseSha: 'e'.repeat(40) },
  ];
  for (const change of changes) {
    assert.equal(taskExceptionTarget({ ...binding, ...change }, report), undefined, JSON.stringify(change));
  }
});

test('rejects any report or check shape outside the single built-in policy failure', () => {
  const reports: Record<string, GateReport> = {
    'report pass': { ...report, status: 'pass' },
    'report error': { ...report, status: 'error' },
    'report base': { ...report, baseSha: 'e'.repeat(40) },
    'no policy check': { ...report, checks: [other] },
    'two policy checks': { ...report, checks: [policy, policy] },
    'second passing policy check': { ...report, checks: [policy, { ...policy, status: 'pass', blocking: [] }] },
    'other fail': withOther({ status: 'fail' }),
    'other error status': withOther({ status: 'error' }),
    'other error text': withOther({ error: 'boom' }),
    'other blocking': withOther({ blocking: [finding] }),
    'blocking formal': { ...report, models: [model(false), model(true)] },
    'strict mode': withPolicy({ mode: 'diff-lines' }),
    'diff-files mode': withPolicy({ mode: 'diff-files' }),
    'other command': withPolicy({ command: 'svega Terraform policy audit' }),
    'custom check id': withPolicy({ customCheckId: 'mine' }),
    'custom tool': withPolicy({ tool: 'custom', customCheckId: 'mine' }),
    'policy error': withPolicy({ error: '' }),
    'policy skip': withPolicy({ skip: { kind: 'disabled', reason: 'off' } }),
    'policy pass': withPolicy({ status: 'pass' }),
    'policy error status': withPolicy({ status: 'error' }),
    'no blocking': withPolicy({ blocking: [] }),
    'two findings': withPolicy({ blocking: [finding, { ...finding, line: 4 }] }),
    'duplicated finding': withPolicy({ blocking: [finding, finding] }),
    'other tool finding': withFinding({ tool: 'custom' }),
    'other rule': withFinding({ ruleId: 'ts/no-explicit-any' }),
    'warning': withFinding({ severity: 'warn' }),
  };
  for (const [name, candidate] of Object.entries(reports)) {
    assert.equal(taskExceptionTarget(binding, candidate), undefined, name);
  }
});

test('accepts canonical relative TypeScript paths only', () => {
  for (const file of ['a.ts', 'a.tsx', 'a.cts', 'a.mts', 'x/a b/値.ts', 'y/a b/値.ts', 'app/[slug]/(g)/page.tsx', '..a/.b.ts']) {
    assert.equal(taskExceptionTarget(binding, withFinding({ file }))?.file, file, file);
  }
  const rejected = [
    '', '.', '..', '/a.ts', 'C:/a.ts', 'a\\b.ts', 'a//b.ts', './a.ts', 'a/./b.ts', 'a/../b.ts', 'a/b.ts/',
    'a\u0000.ts', 'a\n.ts', 'a\u0085.ts', '*.ts', 'src/**/a.ts', 'a?.ts', 'a.js', 'a.TS', 'a.ts.bak', 'a',
  ];
  for (const file of rejected) {
    assert.equal(taskExceptionTarget(binding, withFinding({ file })), undefined, JSON.stringify(file));
  }
});

test('requires safe positive positions', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(taskExceptionTarget(binding, withFinding({ line: value })), undefined, `line ${value}`);
    assert.equal(taskExceptionTarget(binding, withFinding({ column: value })), undefined, `column ${value}`);
  }
  const { column: _column, ...noColumn } = finding;
  assert.equal(taskExceptionTarget(binding, withPolicy({ blocking: [noColumn] })), undefined);
});

test('validates persisted targets with exact own keys', () => {
  assert.equal(isExceptionTarget(JSON.parse(JSON.stringify(target))), true);
  const { column: _column, ...missing } = target;
  const rejected: unknown[] = [
    undefined, null, 'x', [], [target], missing, { ...target, global: true }, { ...missing, col: 9 },
    { ...target, [Symbol('s')]: 1 }, Object.create(target), Object.assign(Object.create({}), target),
    Object.defineProperty({ ...target }, 'hidden', { value: 1 }),
    { ...target, ruleId: 'ts/no-explicit-any' }, { ...target, line: '3' }, { ...target, column: 0 },
    { ...target, file: '../a.ts' }, { ...target, file: 1 }, { ...target, taskId: 'task-0' },
    { ...target, ownerId: ['owner-a'] }, { ...target, headSha: 'b'.repeat(64) }, { ...target, policyHash: null },
  ];
  for (const value of rejected) assert.equal(isExceptionTarget(value), false, String(JSON.stringify(value)));
});

test('digest ignores key order and changes with every field', () => {
  const id = exceptionTargetId(target);
  assert.match(id, /^[0-9a-f]{64}$/);
  const reversed: unknown = Object.fromEntries(Object.entries(target).reverse());
  assert.ok(isExceptionTarget(reversed));
  assert.equal(exceptionTargetId(reversed), id);
  const changes: { readonly [K in Exclude<keyof ExceptionTarget, 'ruleId'>]: ExceptionTarget[K] } = {
    taskId: 'task-754', ownerId: 'owner-b', baseSha: 'e'.repeat(40), headSha: 'e'.repeat(40),
    treeSha: 'e'.repeat(40), policyHash: 'e'.repeat(64), file: 'other/日本 語/value.ts', line: 4, column: 10,
  };
  const ids = Object.entries(changes).map(([key, value]) => exceptionTargetId({ ...target, [key]: value }));
  assert.equal(new Set([id, ...ids]).size, ids.length + 1);
  assert.notEqual(
    exceptionTargetId({ ...target, headSha: binding.treeSha, treeSha: binding.headSha }), id,
  );
  assert.notEqual(exceptionTargetId({ ...target, line: 9, column: 3 }), id);
});
