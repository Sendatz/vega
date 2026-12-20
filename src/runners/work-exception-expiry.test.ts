import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { reconcile } from '../core/work.js';
import { assertInvalidated, createScenarioLoader, EXPIRES, LAST, LATER, observe } from './work-exception.test.fixture.js';

const { scenario, cleanup } = createScenarioLoader();
after(cleanup);

test('a matching exception review stays until the exact expiry', async (t) => {
  const { reviewed, record } = await scenario(t);
  for (const now of [LATER, LAST]) {
    t.mock.timers.setTime(Date.parse(now));
    const seen = await observe(reviewed, record);
    assert.equal(seen.verdictValid?.valid, true, now);
    assert.deepEqual(reconcile(reviewed, seen, now), { item: reviewed, changes: [] });
  }
  t.mock.timers.setTime(Date.parse(EXPIRES));
  await assertInvalidated(reviewed, record, 'Policy exception is expired or lacks current Root authorization.', 'expired');
});
