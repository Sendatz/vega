import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredCheckState, type RequiredCiRun } from './required-ci.js';

const NAME = 'build';
const HEAD = 'a'.repeat(40);
const PASSED_RUN: RequiredCiRun = {
  name: NAME,
  headSha: HEAD,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
};

test('the final failure wins among 200001 runs tied at the latest attempt', () => {
  const runs = Array.from({ length: 200_000 }, () => ({ ...PASSED_RUN }));
  runs.push({ ...PASSED_RUN, conclusion: 'failure' });

  assert.equal(requiredCheckState(runs, NAME, HEAD), 'failed');
});

test('a newer success wins among 200001 matching runs', () => {
  const runs: RequiredCiRun[] = Array.from({ length: 200_000 }, () => ({
    ...PASSED_RUN,
    conclusion: 'failure',
  }));
  runs.push(
    { ...PASSED_RUN, attempt: 2 },
    { ...PASSED_RUN, attempt: 3, name: 'lint', conclusion: 'failure' },
    { ...PASSED_RUN, attempt: 3, headSha: 'b'.repeat(40), conclusion: 'failure' },
  );

  assert.equal(requiredCheckState(runs, NAME, HEAD), 'passed');
});

test('NaN leaves the matching check unproven and preserves the input array', () => {
  const runs = [
    { ...PASSED_RUN, attempt: 2 },
    { ...PASSED_RUN, attempt: Number.NaN },
    { ...PASSED_RUN, conclusion: 'failure' },
  ];
  const original = runs.map((run) => ({ ...run }));

  assert.equal(requiredCheckState(runs, NAME, HEAD), 'unproven');
  assert.deepEqual(runs, original);
});
