import assert from 'node:assert/strict';
import test from 'node:test';
import { recogniseRollupEntry, type RollupEntry } from './ci-rollup.js';

const URL_MAC = 'https://github.com/example/repo/actions/runs/49342900486/job/151866347619';

const ghCheckRun = Object.freeze({
  __typename: 'CheckRun',
  name: 'check (macos-latest)',
  workflowName: 'CI',
  status: 'COMPLETED',
  conclusion: 'CANCELLED',
  startedAt: '2026-12-14T01:49:00Z',
  completedAt: '2026-12-14T02:10:00Z',
  detailsUrl: URL_MAC,
});

const ghStatusContext = Object.freeze({
  __typename: 'StatusContext',
  context: 'ci/legacy',
  state: 'SUCCESS',
  targetUrl: 'https://ci.example.test/build/7',
  startedAt: '2026-12-14T01:50:00Z',
});

const entry = (fields: Partial<RollupEntry>): RollupEntry => ({
  source: 'check-run',
  name: 'check (macos-latest)',
  workflowName: null,
  status: null,
  conclusion: null,
  detailsUrl: null,
  startedAt: null,
  completedAt: null,
  ...fields,
});

const rows: readonly (readonly [string, unknown, RollupEntry | undefined])[] = [
  ['R1 a CheckRun as gh pr view exports it keeps every field', ghCheckRun, entry({
    workflowName: 'CI', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: URL_MAC,
    startedAt: '2026-12-14T01:49:00Z', completedAt: '2026-12-14T02:10:00Z',
  })],
  ['R2 a StatusContext uses context, state and targetUrl', ghStatusContext, entry({
    source: 'status-context', name: 'ci/legacy', conclusion: 'SUCCESS',
    detailsUrl: 'https://ci.example.test/build/7', startedAt: '2026-12-14T01:50:00Z',
  })],
  ['R3 no __typename with a name is a check run', { name: 'check (ubuntu-latest)', status: 'COMPLETED', conclusion: 'SUCCESS' },
    entry({ name: 'check (ubuntu-latest)', status: 'COMPLETED', conclusion: 'SUCCESS' })],
  ['R4 no __typename with only a context is a status context', { context: 'ci/legacy', state: 'PENDING' },
    entry({ source: 'status-context', name: 'ci/legacy', conclusion: 'PENDING' })],
  ['R5 no __typename with both name and context is a check run', { name: 'build', context: 'ci/legacy', state: 'FAILURE' },
    entry({ name: 'build' })],
  ['R6 a CheckRun without a name is not recognised', { __typename: 'CheckRun', context: 'ci/legacy', state: 'SUCCESS' }, undefined],
  ['R7 a StatusContext is named by its context even when a name is present',
    { __typename: 'StatusContext', name: 'build', context: 'ci/legacy', state: 'ERROR' },
    entry({ source: 'status-context', name: 'ci/legacy', conclusion: 'ERROR' })],
  ['R8 __typename in lower case is not recognised', { __typename: 'checkrun', name: 'build', status: 'COMPLETED' }, undefined],
  ['R9 another __typename is not recognised', { __typename: 'CheckSuite', name: 'build', context: 'ci/legacy' }, undefined],
  ['R10 null is not recognised', null, undefined],
  ['R11 an array is not recognised, even with check fields', Object.assign([], { name: 'build', status: 'COMPLETED' }), undefined],
  ['R12 a string is not recognised', 'check (macos-latest)', undefined],
  ['R13 an empty object is not recognised', {}, undefined],
  ['R14 a name with spaces is kept exactly', { name: ' check (macos-latest) ', status: 'COMPLETED' },
    entry({ name: ' check (macos-latest) ', status: 'COMPLETED' })],
  ['R15 non-string fields become null, not text', {
    name: 'build', workflowName: 3, status: 1, conclusion: false, detailsUrl: {}, startedAt: 0, completedAt: [],
  }, entry({ name: 'build' })],
  ['R16 an in-progress run keeps an empty conclusion and a zero completedAt as text',
    { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '', completedAt: '0001-01-01T00:00:00Z' },
    entry({ name: 'build', status: 'IN_PROGRESS', conclusion: '', completedAt: '0001-01-01T00:00:00Z' })],
  ['R17 an empty name is kept', { __typename: 'CheckRun', name: '', status: 'COMPLETED' }, entry({ name: '', status: 'COMPLETED' })],
  ['R18 a null __typename is not treated as absent', { __typename: null, name: 'build', status: 'COMPLETED' }, undefined],
  ['R19 a status context ignores status and conclusion fields',
    { context: 'ci/legacy', state: 'FAILURE', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-14T02:00:00Z' },
    entry({ source: 'status-context', name: 'ci/legacy', conclusion: 'FAILURE' })],
  ['R20 a check run ignores a state field', { name: 'build', status: 'COMPLETED', state: 'SUCCESS', targetUrl: 'https://x.test' },
    entry({ name: 'build', status: 'COMPLETED' })],
  ['R21 a status context name is case-sensitive and untrimmed', { context: ' CI/Legacy', state: 'SUCCESS' },
    entry({ source: 'status-context', name: ' CI/Legacy', conclusion: 'SUCCESS' })],
];

for (const [name, value, expected] of rows) {
  test(name, () => assert.deepStrictEqual(recogniseRollupEntry(value), expected));
}

test('R22 the result is a new object and the input is not changed', () => {
  const result = recogniseRollupEntry(ghCheckRun);
  assert.notEqual(result, ghCheckRun);
  assert.equal(Object.isFrozen(ghCheckRun), true);
  assert.equal(ghCheckRun.conclusion, 'CANCELLED');
});
