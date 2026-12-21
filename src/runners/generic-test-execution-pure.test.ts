import assert from 'node:assert/strict';

import test from 'node:test';

import { fixture } from './generic-test-execution.test.fixture.js';

test('G5 an untrusted repository is not-run', async (t) => {
  const result = await (await fixture(t)).run('true', { trustStatus: 'untrusted' });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('G6 a dry run is not-run', async (t) => {
  const result = await (await fixture(t)).run('true', { trustStatus: 'trusted', dryRun: true });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.execution, { status: 'not-run' });
});
