import assert from 'node:assert/strict';

import test from 'node:test';

import { fixture } from './generic-test-execution.test.fixture.js';

const node = JSON.stringify(process.execPath);

test('G1 a passing Node TAP run is success with its counts', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=tap ok.test.mjs`);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('G2 a failing Node TAP run is failure', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=tap bad.test.mjs`);
  assert.equal(result.status, 'fail');
  assert.equal(result.execution?.status, 'failure');
});

test('G3 an empty extensionless entry run with the spec reporter is unknown', async (t) => {
  const result = await (await fixture(t)).run(`${node} --test --test-reporter=spec checks/load`);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'unknown', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('G4 a shell startup failure is not-run', async (t) => {
  const result = await (await fixture(t)).run('printf "invalid"\0');
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('G7 exit 0 without any report is unknown', async (t) => {
  const result = await (await fixture(t)).run('true');
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'unknown' });
});

test('G8 exit 3 without any report is failure', async (t) => {
  const result = await (await fixture(t)).run('exit 3');
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.execution, { status: 'failure' });
});
