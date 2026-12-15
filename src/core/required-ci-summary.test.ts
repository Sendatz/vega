import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyRequiredCi,
  type RequiredCheckList,
  type RequiredCiRead,
  type RequiredCiRun,
  type RequiredCiVerdict,
} from './required-ci.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';

function run(name: string, conclusion: string | null, attempt = 1, extra: Partial<RequiredCiRun> = {}): RequiredCiRun {
  return Object.freeze({ name, headSha: HEAD, attempt, status: 'completed', conclusion, ...extra });
}

const both: RequiredCheckList = { kind: 'names', names: [MAC, LINUX] };
const runs = (...list: RequiredCiRun[]): RequiredCiRead => ({ kind: 'runs', runs: Object.freeze(list) });
const queued = (name: string): RequiredCiRun => run(name, null, 1, { status: 'queued' });

const rows: readonly (readonly [string, RequiredCheckList, RequiredCiRead, RequiredCiVerdict])[] = [
  ['S1 an unreadable list is reported before unreadable runs',
    { kind: 'unreadable', reason: 'no trusted config' }, { kind: 'unreadable', reason: 'gh failed' },
    { status: 'list-unreadable', reason: 'no trusted config' }],
  ['S2 explicitly none required does not need the runs',
    { kind: 'none' }, { kind: 'unreadable', reason: 'gh failed' }, { status: 'none-required' }],
  ['S3 explicitly none required ignores a failed run',
    { kind: 'none' }, runs(run(MAC, 'failure')), { status: 'none-required' }],
  ['S4 unreadable runs keep the reason unchanged',
    both, { kind: 'unreadable', reason: ' Gh failed ' }, { status: 'runs-unreadable', reason: ' Gh failed ' }],
  ['S5 every required check passed', both, runs(run(LINUX, 'success'), run(MAC, 'success')),
    { status: 'passed', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'passed' }] }],
  ['S6 checks keep the order of the required list', { kind: 'names', names: [LINUX, MAC] },
    runs(run(MAC, 'success'), run(LINUX, 'success')),
    { status: 'passed', checks: [{ name: LINUX, state: 'passed' }, { name: MAC, state: 'passed' }] }],
  ['S7 a repeated required name is listed once', { kind: 'names', names: [MAC, MAC, LINUX] },
    runs(run(MAC, 'success'), run(LINUX, 'success')),
    { status: 'passed', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'passed' }] }],
  ['S8 one required check is missing', both, runs(run(MAC, 'success')),
    { status: 'missing', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'missing' }] }],
  ['S9 failed ranks before pending', both, runs(queued(MAC), run(LINUX, 'failure')),
    { status: 'failed', checks: [{ name: MAC, state: 'pending' }, { name: LINUX, state: 'failed' }] }],
  ['S10 pending ranks before missing', both, runs(queued(LINUX)),
    { status: 'pending', checks: [{ name: MAC, state: 'missing' }, { name: LINUX, state: 'pending' }] }],
  ['S11 missing ranks before unproven', both, runs(run(LINUX, 'cancelled')),
    { status: 'missing', checks: [{ name: MAC, state: 'missing' }, { name: LINUX, state: 'unproven' }] }],
  ['S12 unproven ranks before passed', both, runs(run(MAC, 'cancelled'), run(LINUX, 'success')),
    { status: 'unproven', checks: [{ name: MAC, state: 'unproven' }, { name: LINUX, state: 'passed' }] }],
  ['S13 successes for another head only', both, runs(run(MAC, 'success', 1, { headSha: OTHER }), run(LINUX, 'success', 1, { headSha: OTHER })),
    { status: 'missing', checks: [{ name: MAC, state: 'missing' }, { name: LINUX, state: 'missing' }] }],
  ['S14 an old success and the latest failure', both, runs(run(MAC, 'success', 1), run(MAC, 'failure', 2), run(LINUX, 'success')),
    { status: 'failed', checks: [{ name: MAC, state: 'failed' }, { name: LINUX, state: 'passed' }] }],
  ['S15 an empty reason is kept', both, { kind: 'unreadable', reason: '' }, { status: 'runs-unreadable', reason: '' }],
  ['S16 a readable empty run list is missing, not unreadable', both, runs(),
    { status: 'missing', checks: [{ name: MAC, state: 'missing' }, { name: LINUX, state: 'missing' }] }],
];

for (const [name, list, read, expected] of rows) {
  test(name, () => assert.deepEqual(classifyRequiredCi(list, read, HEAD), expected));
}

test('S17 an unreadable list keeps its reason unchanged', () => {
  assert.deepEqual(classifyRequiredCi({ kind: 'unreadable', reason: ' No trusted config ' }, runs(), HEAD),
    { status: 'list-unreadable', reason: ' No trusted config ' });
});

test('S18 an unreadable list keeps an empty reason', () => {
  assert.deepEqual(classifyRequiredCi({ kind: 'unreadable', reason: '' }, runs(), HEAD), { status: 'list-unreadable', reason: '' });
});

test('S19 a repeated name keeps the position of its first occurrence', () => {
  assert.deepEqual(classifyRequiredCi({ kind: 'names', names: [MAC, LINUX, MAC] }, runs(run(MAC, 'success'), run(LINUX, 'failure')), HEAD),
    { status: 'failed', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'failed' }] });
});
