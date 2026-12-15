import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCostEntry, type CostEntryName, type CostEntryValues } from './cli-cost-entry.js';

const ok: CostEntryValues = { 'run-id': ['run-1'], 'job-id': ['job-1'], attempt: ['1'], 'cost-usd': ['0.25'] };
function without(name: CostEntryName, values: CostEntryValues = ok): CostEntryValues {
  const { [name]: _removed, ...rest } = values;
  return rest;
}

const accepted: readonly (readonly [string, CostEntryValues, object])[] = [
  ['C1 one value each', ok, { runId: 'run-1', jobId: 'job-1', attempt: 1, costUsd: 0.25 }],
  ['C2 nine-place price', { ...ok, 'cost-usd': ['0.000000150'] }, { runId: 'run-1', jobId: 'job-1', attempt: 1, costUsd: 1.5e-7 }],
  ['C3 zero price', { ...ok, 'cost-usd': ['0'] }, { runId: 'run-1', jobId: 'job-1', attempt: 1, costUsd: 0 }],
  ['C4 leading zeros in attempt', { ...ok, attempt: ['007'] }, { runId: 'run-1', jobId: 'job-1', attempt: 7, costUsd: 0.25 }],
  ['C5 identifiers are not trimmed', { ...ok, 'run-id': [' r 1 '] }, { runId: ' r 1 ', jobId: 'job-1', attempt: 1, costUsd: 0.25 }],
  ['C27 job id is returned untrimmed', { ...ok, 'job-id': [' j '] }, { runId: 'run-1', jobId: ' j ', attempt: 1, costUsd: 0.25 }],
];
for (const [name, values, expected] of accepted) {
  test(name, () => assert.deepEqual(parseCostEntry(values, []), expected));
}

const rejected: readonly (readonly [string, CostEntryValues, readonly string[], string])[] = [
  ['C6 one extra operand', ok, ['extra'], 'Unexpected argument: extra'],
  ['C7 two extra operands', ok, ['a', 'b'], 'Unexpected argument: a b'],
  ['C8 an empty operand', ok, [''], 'Unexpected argument: '],
  ['C9 operands are checked before missing values', {}, ['x'], 'Unexpected argument: x'],
  ['C10 repeated run id', { ...ok, 'run-id': ['a', 'a'] }, [], '--run-id may be given only once'],
  ['C11 repeated price', { ...ok, 'cost-usd': ['1', '1'] }, [], '--cost-usd may be given only once'],
  ['C12 missing price', without('cost-usd'), [], '--cost-usd is required'],
  ['C13 empty list for job id', { ...ok, 'job-id': [] }, [], '--job-id is required'],
  ['C14 blank job id', { ...ok, 'job-id': ['  '] }, [], '--job-id is required'],
  ['C15 names are checked in order', { attempt: ['1', '2'] }, [], '--run-id is required'],
  ['C16 repeated run id before missing job id', { 'run-id': ['a', 'b'] }, [], '--run-id may be given only once'],
  ['C17 missing price before a bad attempt', without('cost-usd', { ...ok, attempt: ['0'] }), [], '--cost-usd is required'],
  ['C18 attempt zero', { ...ok, attempt: ['0'] }, [], '--attempt must be an integer of at least 1'],
  ['C19 decimal attempt', { ...ok, attempt: ['1.0'] }, [], '--attempt must be an integer of at least 1'],
  ['C20 signed attempt', { ...ok, attempt: ['+1'] }, [], '--attempt must be an integer of at least 1'],
  ['C21 padded attempt', { ...ok, attempt: [' 1'] }, [], '--attempt must be an integer of at least 1'],
  ['C22 unsafe attempt', { ...ok, attempt: ['9007199254740992'] }, [], '--attempt must be an integer of at least 1'],
  ['C23 bad attempt before a bad price', { ...ok, attempt: ['0'], 'cost-usd': ['1e-7'] }, [], '--attempt must be an integer of at least 1'],
  ['C24 exponent price', { ...ok, 'cost-usd': ['1e-7'] }, [], '--cost-usd must be a plain nonnegative decimal within range'],
  ['C25 negative price', { ...ok, 'cost-usd': ['-1'] }, [], '--cost-usd must be a plain nonnegative decimal within range'],
  ['C26 repeat is reported before blank for the same name', { ...ok, 'run-id': ['', 'a'] }, [], '--run-id may be given only once'],
];
for (const [name, values, operands, message] of rejected) {
  test(name, () => assert.throws(() => parseCostEntry(values, operands), { message }));
}
