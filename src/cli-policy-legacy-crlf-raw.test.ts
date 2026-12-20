import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clean, crlf, debt, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('CRLF written without a checkout conversion is still a change', async (t) => {
  const { set, check } = await fixture(t);
  set(spec, crlf(debt));
  const { code, suppressed, blocking } = await check();
  assert.deepEqual({ code, suppressed, blocking: blocking.length }, { code: 1, suppressed: 0, blocking: 51 });
});

test('CRLF committed in the blob keeps matching exact bytes', async (t) => {
  const { set, check } = await fixture(t, crlf(debt));
  set(spec, crlf(debt + clean));
  assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  set(spec, debt + clean);
  assert.equal((await check()).blocking.length, 51);
});
