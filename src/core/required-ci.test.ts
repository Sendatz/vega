import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredCheckState, type RequiredCheckState, type RequiredCiRun } from './required-ci.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const NAME = 'check (macos-latest)';

function run(conclusion: string | null, attempt = 1, extra: Partial<RequiredCiRun> = {}): RequiredCiRun {
  return Object.freeze({ name: NAME, headSha: HEAD, attempt, status: 'completed', conclusion, ...extra });
}

const rows: readonly (readonly [string, readonly RequiredCiRun[], RequiredCheckState])[] = [
  ['R1 one successful run at the head', [run('success')], 'passed'],
  ['R2 no runs', [], 'missing'],
  ['R3 a successful run for another head only', [run('success', 1, { headSha: OTHER })], 'missing'],
  ['R4 a name that differs only in case', [run('success', 1, { name: 'Check (macos-latest)' })], 'missing'],
  ['R5 the head in capitals', [run('success', 1, { headSha: HEAD.toUpperCase() })], 'missing'],
  ['R6 queued', [run(null, 1, { status: 'queued' })], 'pending'],
  ['R7 in progress', [run(null, 1, { status: 'in_progress' })], 'pending'],
  ['R8 failure', [run('failure')], 'failed'],
  ['R9 timed out', [run('timed_out')], 'failed'],
  ['R10 cancelled', [run('cancelled')], 'unproven'],
  ['R11 skipped', [run('skipped')], 'unproven'],
  ['R12 neutral', [run('neutral')], 'unproven'],
  ['R13 completed without a conclusion', [run(null)], 'unproven'],
  ['R14 SUCCESS in capitals', [run('SUCCESS')], 'unproven'],
  ['R15 action required', [run('action_required')], 'unproven'],
  ['R16 startup failure', [run('startup_failure')], 'unproven'],
  ['R17 an old success and the latest failure', [run('success', 1), run('failure', 2)], 'failed'],
  ['R18 an old failure and the latest success', [run('failure', 1), run('success', 2)], 'passed'],
  ['R19 the latest attempt is found in any array order', [run('success', 2), run('failure', 1)], 'passed'],
  ['R20 the same attempt with a success and a failure', [run('success'), run('failure')], 'failed'],
  ['R21 the same attempt with a success and a running job', [run('success'), run(null, 1, { status: 'in_progress' })], 'pending'],
  ['R22 the same attempt with a success and a cancel', [run('success'), run('cancelled')], 'unproven'],
  ['R23 failure ranks before pending', [run(null, 1, { status: 'queued' }), run('failure')], 'failed'],
  ['R24 pending ranks before unproven', [run('skipped'), run(null, 1, { status: 'queued' })], 'pending'],
  ['R25 a later attempt on another head is ignored', [run('success', 1), run('failure', 3, { headSha: OTHER })], 'passed'],
  ['R26 a name with a trailing space', [run('success', 1, { name: `${NAME} ` })], 'missing'],
  ['R27 the latest attempt is still running', [run('success', 1), run(null, 2, { status: 'in_progress' })], 'pending'],
  ['R28 queued with a stale failure conclusion', [run('failure', 1, { status: 'queued' })], 'pending'],
];

for (const [name, runs, expected] of rows) {
  test(name, () => assert.equal(requiredCheckState(Object.freeze([...runs]), NAME, HEAD), expected));
}
