import assert from 'node:assert/strict';
import test from 'node:test';
import { rollupRequiredCiRead } from './ci-rollup.js';
import { classifyRequiredCi, type RequiredCheckList, type RequiredCiVerdict } from './required-ci.js';

const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';
const both: RequiredCheckList = { kind: 'names', names: [MAC, LINUX] };
const UNREADABLE = 'statusCheckRollup is missing or not a list';

const job = (name: string, conclusion: string, url: string, status = 'COMPLETED') =>
  Object.freeze({ name, conclusion, status, detailsUrl: `https://github.com/example/repo/actions/runs/${url}` });

const replay: readonly (readonly [string, string, readonly unknown[], RequiredCiVerdict['status']])[] = [
  ['D1 open PR #1 (both passed)', 'e24293c506c4ac0d431a49d48046f12c1573f535', [
    job(LINUX, 'SUCCESS', '47959212390/job/147116902266'), job(MAC, 'SUCCESS', '47959212390/job/147116902720'),
  ], 'passed'],
  ['D2 open PR #405 (macOS cancelled before a runner was assigned)', '2b240d5683fdb06e5a3198f8aeb6c77878389e58', [
    job(LINUX, 'SUCCESS', '49342900486/job/151866351587'), job(MAC, 'CANCELLED', '49342900486/job/151866347619'),
  ], 'unproven'],
  ['D3 open PR #115 (Ubuntu failed)', '3d94d5ed12c80d5ac5f136283231126ee9f0d8c2', [
    job(LINUX, 'FAILURE', '48969171492/job/150615789366'), job(MAC, 'SUCCESS', '48969171492/job/150615789600'),
  ], 'failed'],
  ['D4 open PR #184 (both failed)', '69a24e8c84c35e8ed4997cbfd1777977b0be44c0', [
    job(LINUX, 'FAILURE', '49099713230/job/151034792458'), job(MAC, 'FAILURE', '49099713230/job/151034792246'),
  ], 'failed'],
];

for (const [name, head, rollup, expected] of replay) {
  test(name, () => assert.equal(classifyRequiredCi(both, rollupRequiredCiRead(rollup, head), head).status, expected));
}

const HEAD = 'a'.repeat(40);
const check = (name: string, conclusion: string | null, status = 'COMPLETED', workflowName = 'CI') =>
  Object.freeze({ __typename: 'CheckRun', name, workflowName, status, conclusion });

test('D5 null means gh reported no checks: readable and empty', () => {
  assert.deepStrictEqual(rollupRequiredCiRead(null, HEAD), { kind: 'runs', runs: [] });
});

for (const [name, value] of [
  ['D6 a missing rollup is unreadable', undefined],
  ['D7 an object is unreadable', { nodes: [] }],
  ['D8 a string is unreadable', '[]'],
] as const) {
  test(name, () => assert.deepStrictEqual(rollupRequiredCiRead(value, HEAD), { kind: 'unreadable', reason: UNREADABLE }));
}

test('D9 an empty list is readable and empty', () => {
  assert.deepStrictEqual(rollupRequiredCiRead([], HEAD), { kind: 'runs', runs: [] });
});

test('D10 entries that are not recognised or not mapped are skipped, the rest keep input order', () => {
  const read = rollupRequiredCiRead([
    check(LINUX, 'SUCCESS'),
    null,
    { __typename: 'CheckSuite', name: MAC },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR' },
    check(MAC, 'SUCCESS', 'DONE'),
    check(MAC, 'FAILURE'),
  ], HEAD);
  assert.equal(read.kind, 'runs');
  assert.deepStrictEqual(read.kind === 'runs' ? read.runs.map((run) => [run.name, run.source, run.conclusion]) : [], [
    [LINUX, 'check-run', 'success'], ['ci/legacy', 'status-context', 'error'], [MAC, 'check-run', 'failure'],
  ]);
});

test('D11 runs are not sorted', () => {
  const read = rollupRequiredCiRead([check(LINUX, 'SUCCESS'), check(MAC, 'SUCCESS')], HEAD);
  assert.deepStrictEqual(read.kind === 'runs' ? read.runs.map((run) => run.name) : [], [LINUX, MAC]);
});

test('D12 every run carries the given head and attempt 0', () => {
  const read = rollupRequiredCiRead([check(LINUX, 'SUCCESS'), check(MAC, null, 'QUEUED')], HEAD);
  assert.deepStrictEqual(read.kind === 'runs' ? read.runs.map((run) => [run.headSha, run.attempt]) : [], [[HEAD, 0], [HEAD, 0]]);
});

test('D13 two checks with the same name from different workflows are both kept, and the failure counts', () => {
  const read = rollupRequiredCiRead([check(MAC, 'SUCCESS', 'COMPLETED', 'CI'), check(MAC, 'FAILURE', 'COMPLETED', 'Nightly'), check(LINUX, 'SUCCESS')], HEAD);
  assert.deepStrictEqual(read.kind === 'runs' ? read.runs.map((run) => run.workflowName) : [], ['CI', 'Nightly', 'CI']);
  assert.equal(classifyRequiredCi(both, read, HEAD).status, 'failed');
});

test('D14 a re-run success listed after an older failure does not hide it (no attempt in the rollup)', () => {
  const read = rollupRequiredCiRead([check(MAC, 'FAILURE'), check(MAC, 'SUCCESS'), check(LINUX, 'SUCCESS')], HEAD);
  assert.equal(classifyRequiredCi(both, read, HEAD).status, 'failed');
});

test('D15 a partial rollup leaves the absent required check missing', () => {
  const verdict = classifyRequiredCi(both, rollupRequiredCiRead([check(MAC, 'SUCCESS')], HEAD), HEAD);
  assert.deepStrictEqual(verdict, { status: 'missing', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'missing' }] });
});

test('D16 an explicit "none required" is not confused with an unreadable rollup', () => {
  const unreadable = rollupRequiredCiRead(undefined, HEAD);
  assert.deepStrictEqual(classifyRequiredCi({ kind: 'none' }, unreadable, HEAD), { status: 'none-required' });
  assert.deepStrictEqual(classifyRequiredCi(both, unreadable, HEAD), { status: 'runs-unreadable', reason: UNREADABLE });
});

test('D17 the input list is not changed', () => {
  const rollup = Object.freeze([check(MAC, 'SUCCESS'), check(LINUX, 'SUCCESS')]);
  rollupRequiredCiRead(rollup, HEAD);
  assert.deepStrictEqual(rollup.map((entry) => entry.name), [MAC, LINUX]);
});
