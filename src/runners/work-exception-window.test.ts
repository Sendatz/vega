import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { reconcile } from '../core/work.js';
import type { WorkEvent, WorkObservation } from '../types.js';
import {
  BEFORE_SIGNED, createScenarioLoader, EXPIRED, EXPIRES, LAST, observe, SIGNED,
} from './work-exception.test.fixture.js';

const { scenario, cleanup } = createScenarioLoader();
after(cleanup);

test('a task without an exception is unchanged', async (t) => {
  const { passed, reviewed, record } = await scenario(t, false);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  const seen = await observe(reviewed, record);
  assert.equal(seen.verdictValid?.valid, true);
  assert.deepEqual(reconcile(reviewed, seen, EXPIRES), { item: reviewed, changes: [] });
  const missing = await observe(reviewed);
  assert.equal(missing.verdictValid, undefined);
  assert.deepEqual(reconcile(reviewed, missing, EXPIRES), { item: reviewed, changes: [] });
  assert.deepEqual(reconcile(passed, await observe(passed), EXPIRES), { item: passed, changes: [] });
});

test('a checks-passed exception goes back to in-progress outside its window', async (t) => {
  const { passed, receipt } = await scenario(t);
  const seen = await observe(passed);
  for (const now of [SIGNED, LAST]) {
    assert.deepEqual(reconcile(passed, seen, now), { item: passed, changes: [] }, now);
  }
  const unseen: WorkObservation = { worktreeExists: false, remote: { available: false, reason: 'skipped' } };
  for (const [now, observation] of [[BEFORE_SIGNED, seen], [EXPIRES, seen], [EXPIRES, unseen]] as const) {
    const next = reconcile(passed, observation, now);
    const event = { at: now, from: 'checks-passed', to: 'in-progress', cause: 'observed', note: EXPIRED } as const;
    assert.equal(next.item.stage, 'in-progress');
    assert.equal('gate' in next.item, false);
    assert.deepEqual(next.changes, [event]);
    assert.deepEqual(next.item.history, [...passed.history, event]);
    assert.ok(next.item.history.some((entry: WorkEvent) => entry.exception?.digest === receipt?.digest));
  }
});

test('expiry does not undo a merge that already happened', async (t) => {
  const { passed } = await scenario(t);
  const merged: readonly WorkObservation[] = [
    { worktreeExists: true, remote: { available: true, pr: { number: 4, state: 'merged', headSha: passed.gate.headSha, ci: 'none' } } },
    { worktreeExists: true, headIsAncestorOfTrunk: true, remote: { available: false, reason: 'skipped' } },
  ];
  for (const seen of merged) {
    const next = reconcile(passed, seen, EXPIRES);
    assert.equal(next.item.stage, 'checks-passed');
    assert.deepEqual(next.changes, []);
  }
});
