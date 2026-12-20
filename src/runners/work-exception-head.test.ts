import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { reconcile } from '../core/work.js';
import { createScenarioLoader, LATER, observe } from './work-exception.test.fixture.js';

const { scenario, cleanup } = createScenarioLoader();
after(cleanup);

test('an exception never carries to a moved head', async (t) => {
  const { reviewed, record, commit } = await scenario(t, true, { dedicated: true });
  commit('more.txt', 'more\n');
  const seen = await observe(reviewed, record);
  assert.equal(seen.verdictValid?.valid, false);
  assert.equal(reconcile(reviewed, seen, LATER).item.stage, 'in-progress');
});
