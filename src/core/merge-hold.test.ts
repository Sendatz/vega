import assert from 'node:assert/strict';
import test from 'node:test';
import type { LandingAction } from '../types.js';
import { mergeHold, type MergeHold } from './merge-hold.js';
import type { RequiredCheckState, RequiredCiVerdict } from './required-ci.js';

const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';

const verdict = (status: RequiredCheckState, ...checks: readonly (readonly [string, RequiredCheckState])[]): RequiredCiVerdict =>
  Object.freeze({ status, checks: Object.freeze(checks.map(([name, state]) => Object.freeze({ name, state }))) });

const passed = verdict('passed', [MAC, 'passed'], [LINUX, 'passed']);
const none: RequiredCiVerdict = Object.freeze({ status: 'none-required' });

const rows: readonly (readonly [string, RequiredCiVerdict, LandingAction | undefined, MergeHold | undefined])[] = [
  ['H1 required CI passed and trunk impact is merge: offer the merge', passed, 'merge', undefined],
  ['H2 no checks are required and trunk impact is merge: offer the merge', none, 'merge', undefined],
  ['H3 CI passed but the impact was not evaluated', passed, undefined, { kind: 'impact-unresolved', impact: 'not-evaluated' }],
  ['H4 CI passed but the merge result must be checked', passed, 'check-merge-result', { kind: 'impact-unresolved', impact: 'check-merge-result' }],
  ['H5 CI passed but a rebase is required', passed, 'rebase-required', { kind: 'impact-unresolved', impact: 'rebase-required' }],
  ['H6 CI passed but a third rebase is held', passed, 'hold-third-rebase', { kind: 'impact-unresolved', impact: 'hold-third-rebase' }],
  ['H7 CI passed but no review applies', passed, 'blocked-no-verdict', { kind: 'impact-unresolved', impact: 'blocked-no-verdict' }],
  ['H8 CI passed but weakened checks are unapproved', passed, 'blocked-unverified-loosening',
    { kind: 'impact-unresolved', impact: 'blocked-unverified-loosening' }],
  ['H9 none required and the impact was not evaluated', none, undefined, { kind: 'impact-unresolved', impact: 'not-evaluated' }],
  ['H10 the required list is unreadable', { status: 'list-unreadable', reason: 'no trusted config' }, 'merge',
    { kind: 'ci-unreadable', reason: 'no trusted config' }],
  ['H11 the runs are unreadable and the reason is kept untrimmed', { status: 'runs-unreadable', reason: ' gh failed ' }, 'merge',
    { kind: 'ci-unreadable', reason: ' gh failed ' }],
  ['H12 an empty reason stays empty', { status: 'runs-unreadable', reason: '' }, 'merge', { kind: 'ci-unreadable', reason: '' }],
  ['H13 a failure lists only the failed checks', verdict('failed', [MAC, 'failed'], [LINUX, 'pending']), 'merge',
    { kind: 'ci-failed', checks: [MAC] }],
  ['H14 failed checks keep the verdict order', verdict('failed', [LINUX, 'failed'], [MAC, 'failed']), 'merge',
    { kind: 'ci-failed', checks: [LINUX, MAC] }],
  ['H15 pending lists only the pending checks', verdict('pending', [MAC, 'pending'], [LINUX, 'passed']), 'merge',
    { kind: 'ci-pending', checks: [MAC] }],
  ['H16 a missing check is unconfirmed', verdict('missing', [MAC, 'passed'], [LINUX, 'missing']), 'merge',
    { kind: 'ci-unconfirmed', checks: [LINUX] }],
  ['H17 an unproven check is unconfirmed', verdict('unproven', [MAC, 'unproven'], [LINUX, 'passed']), 'merge',
    { kind: 'ci-unconfirmed', checks: [MAC] }],
  ['H18 missing and unproven are listed together in verdict order', verdict('missing', [MAC, 'unproven'], [LINUX, 'missing']), 'merge',
    { kind: 'ci-unconfirmed', checks: [MAC, LINUX] }],
  ['H19 CI is reported before an unevaluated impact', verdict('pending', [MAC, 'pending']), undefined,
    { kind: 'ci-pending', checks: [MAC] }],
  ['H20 a CI failure blocks even a merge impact', verdict('failed', [MAC, 'failed']), 'merge', { kind: 'ci-failed', checks: [MAC] }],
  ['H21 unreadable CI is reported before a rebase', { status: 'runs-unreadable', reason: 'gh timed out' }, 'rebase-required',
    { kind: 'ci-unreadable', reason: 'gh timed out' }],
  ['H22 repeated names are not de-duplicated', verdict('failed', [MAC, 'failed'], [MAC, 'failed']), 'merge',
    { kind: 'ci-failed', checks: [MAC, MAC] }],
  ['H23 the verdict status decides, not the listed states', verdict('passed', [MAC, 'pending']), 'merge', undefined],
  ['H24 an unproven verdict with no unconfirmed rows gives an empty list', verdict('unproven', [MAC, 'passed']), 'merge',
    { kind: 'ci-unconfirmed', checks: [] }],
];

for (const [name, ci, impact, expected] of rows) {
  test(name, () => assert.deepStrictEqual(mergeHold(ci, impact), expected));
}

test('H25 a mutable verdict and its rows retain order and raw names', () => {
  const input: RequiredCiVerdict = { status: 'failed', checks: [
    { name: ' z ', state: 'failed' }, { name: 'A', state: 'pending' }, { name: 'E', state: 'failed' },
  ] };
  const original = structuredClone(input);
  assert.deepStrictEqual(mergeHold(input, 'merge'), { kind: 'ci-failed', checks: [' z ', 'E'] });
  assert.deepStrictEqual(input, original);
});
