import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkRemoteObservation } from '../types.js';
import { scenario } from './work-exception-prereview.test.fixture.js';

test('ordinary checks ignore a moved base', async (t) => {
  const { b, git, ordinary, observe } = await scenario(t);
  git('update-ref', 'refs/heads/main', b);
  const { seen, result, proofs } = await observe(ordinary);
  assert.equal(Object.hasOwn(seen, 'exceptionBaseUnproven'), false);
  assert.equal(result.item.stage, 'checks-passed');
  assert.deepEqual(proofs, []);
});

test('incorporated and expired exceptions keep their previous outcome', async (t) => {
  const { b, c, git, checked, expiresAt, observe } = await scenario(t);
  git('update-ref', 'refs/heads/main', c);
  assert.equal((await observe(checked)).result.item.stage, 'checks-passed');
  assert.equal((await observe(checked, { at: expiresAt })).result.item.stage, 'checks-passed');
  const merged: WorkRemoteObservation = { available: true, pr: { number: 7, state: 'merged', headSha: c, ci: 'passing' } };
  git('update-ref', 'refs/heads/main', b);
  assert.equal((await observe(checked, { remote: merged })).result.item.stage, 'checks-passed');
  const expired = await observe(checked, { at: expiresAt });
  assert.equal(expired.result.changes[0]?.note, 'Policy exception is expired or not yet valid. Run new checks.');
});
