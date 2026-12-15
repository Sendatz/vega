import assert from 'node:assert/strict';
import test from 'node:test';
import { rollupRun, type RollupEntry, type RollupRun } from './ci-rollup.js';
import { requiredCheckState, type RequiredCheckState } from './required-ci.js';

const HEAD = 'a'.repeat(40);
const MAC = 'check (macos-latest)';
const URL_MAC = 'https://github.com/example/repo/actions/runs/49342900486/job/151866347619';

const check = (status: string | null, conclusion: string | null, extra: Partial<RollupEntry> = {}): RollupEntry => Object.freeze({
  source: 'check-run',
  name: MAC,
  workflowName: 'CI',
  status,
  conclusion,
  detailsUrl: URL_MAC,
  startedAt: '2026-12-14T01:49:00Z',
  completedAt: '2026-12-14T02:10:00Z',
  ...extra,
});

const context = (state: string | null, extra: Partial<RollupEntry> = {}): RollupEntry => Object.freeze({
  source: 'status-context',
  name: 'ci/legacy',
  workflowName: null,
  status: null,
  conclusion: state,
  detailsUrl: 'https://ci.example.test/build/7',
  startedAt: '2026-12-14T01:50:00Z',
  completedAt: null,
  ...extra,
});

const pick = (run: RollupRun | undefined) => run === undefined ? undefined : { status: run.status, conclusion: run.conclusion };

test('V1 a completed success keeps the identity and takes the head and attempt 0', () => {
  assert.deepStrictEqual(rollupRun(check('COMPLETED', 'SUCCESS'), HEAD), {
    name: MAC,
    headSha: HEAD,
    attempt: 0,
    status: 'completed',
    conclusion: 'success',
    source: 'check-run',
    workflowName: 'CI',
    detailsUrl: URL_MAC,
    startedAt: '2026-12-14T01:49:00Z',
    completedAt: '2026-12-14T02:10:00Z',
  });
});

test('V2 a status context keeps its identity with a null workflow and completion time', () => {
  assert.deepStrictEqual(rollupRun(context('SUCCESS'), HEAD), {
    name: 'ci/legacy',
    headSha: HEAD,
    attempt: 0,
    status: 'completed',
    conclusion: 'success',
    source: 'status-context',
    workflowName: null,
    detailsUrl: 'https://ci.example.test/build/7',
    startedAt: '2026-12-14T01:50:00Z',
    completedAt: null,
  });
});

const states: readonly (readonly [string, RollupEntry, { status: string; conclusion: string | null } | undefined])[] = [
  ['V3 IN_PROGRESS with an empty conclusion', check('IN_PROGRESS', ''), { status: 'in_progress', conclusion: null }],
  ['V4 QUEUED', check('QUEUED', null), { status: 'queued', conclusion: null }],
  ['V5 REQUESTED', check('REQUESTED', null), { status: 'queued', conclusion: null }],
  ['V6 WAITING', check('WAITING', null), { status: 'queued', conclusion: null }],
  ['V7 PENDING', check('PENDING', null), { status: 'queued', conclusion: null }],
  ['V8 no status', check(null, 'SUCCESS'), undefined],
  ['V9 status in lower case', check('completed', 'SUCCESS'), undefined],
  ['V10 status in mixed case', check('Completed', 'SUCCESS'), undefined],
  ['V11 an unknown status', check('DONE', 'SUCCESS'), undefined],
  ['V12 a status that is an Object prototype name', check('constructor', 'SUCCESS'), undefined],
  ['V13 FAILURE', check('COMPLETED', 'FAILURE'), { status: 'completed', conclusion: 'failure' }],
  ['V14 TIMED_OUT', check('COMPLETED', 'TIMED_OUT'), { status: 'completed', conclusion: 'timed_out' }],
  ['V15 CANCELLED', check('COMPLETED', 'CANCELLED'), { status: 'completed', conclusion: 'cancelled' }],
  ['V16 SKIPPED', check('COMPLETED', 'SKIPPED'), { status: 'completed', conclusion: 'skipped' }],
  ['V17 NEUTRAL', check('COMPLETED', 'NEUTRAL'), { status: 'completed', conclusion: 'neutral' }],
  ['V18 ACTION_REQUIRED', check('COMPLETED', 'ACTION_REQUIRED'), { status: 'completed', conclusion: 'action_required' }],
  ['V19 STARTUP_FAILURE', check('COMPLETED', 'STARTUP_FAILURE'), { status: 'completed', conclusion: 'startup_failure' }],
  ['V20 STALE', check('COMPLETED', 'STALE'), { status: 'completed', conclusion: 'stale' }],
  ['V21 a conclusion already in lower case is not trusted', check('COMPLETED', 'success'), { status: 'completed', conclusion: null }],
  ['V22 a conclusion in mixed case is not trusted', check('COMPLETED', 'Success'), { status: 'completed', conclusion: null }],
  ['V23 an unknown conclusion', check('COMPLETED', 'BOGUS'), { status: 'completed', conclusion: null }],
  ['V24 a completed run with no conclusion', check('COMPLETED', null), { status: 'completed', conclusion: null }],
  ['V25 a status context SUCCESS', context('SUCCESS'), { status: 'completed', conclusion: 'success' }],
  ['V26 a status context FAILURE', context('FAILURE'), { status: 'completed', conclusion: 'failure' }],
  ['V27 a status context ERROR', context('ERROR'), { status: 'completed', conclusion: 'error' }],
  ['V28 a status context PENDING', context('PENDING'), { status: 'queued', conclusion: null }],
  ['V29 a status context EXPECTED', context('EXPECTED'), { status: 'queued', conclusion: null }],
  ['V30 a status context state in lower case', context('success'), undefined],
  ['V31 a status context without a state', context(null), undefined],
  ['V32 a status context state that is an Object prototype name', context('toString'), undefined],
  ['V33 a status context is decided by its state, not a status field', context('PENDING', { status: 'COMPLETED' }),
    { status: 'queued', conclusion: null }],
];

for (const [name, input, expected] of states) {
  test(name, () => assert.deepStrictEqual(pick(rollupRun(input, HEAD)), expected));
}

test('V34 the head is copied as given, not case-folded', () => {
  assert.equal(rollupRun(check('COMPLETED', 'SUCCESS'), 'A'.repeat(40))?.headSha, 'A'.repeat(40));
});

test('V35 the name is copied exactly', () => {
  assert.equal(rollupRun(check('COMPLETED', 'SUCCESS', { name: ' Check (macos-latest) ' }), HEAD)?.name, ' Check (macos-latest) ');
});

const classified: readonly (readonly [string, RollupEntry, RequiredCheckState])[] = [
  ['V36 a mapped success passes the required check', check('COMPLETED', 'SUCCESS'), 'passed'],
  ['V37 a mapped failure fails it', check('COMPLETED', 'FAILURE'), 'failed'],
  ['V38 a mapped run in progress is pending', check('IN_PROGRESS', ''), 'pending'],
  ['V39 a mapped cancel is unproven', check('COMPLETED', 'CANCELLED'), 'unproven'],
  ['V40 a mapped status context error is unproven', context('ERROR', { name: MAC }), 'unproven'],
];

for (const [name, input, expected] of classified) {
  test(name, () => {
    const run = rollupRun(input, HEAD);
    assert.notEqual(run, undefined);
    assert.equal(requiredCheckState(run === undefined ? [] : [run], MAC, HEAD), expected);
  });
}
