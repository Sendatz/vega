import assert from 'node:assert/strict';

import test from 'node:test';

import { runTsJsTest } from './ts-js.js';

import { fixture } from './ts-js-test-execution.test.fixture.js';

test('J4 a refused isolated run is not-run', async (t) => {
  const paths = await fixture(t, {});
  const result = await runTsJsTest({ ...paths, mode: 'unit', isolated: true });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.execution, { status: 'not-run' });
});
