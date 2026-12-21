import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { runFeatureSession } from './feature-session.js';
import { fixture } from './feature-session.test.fixture.js';

test('an exercise setup error does not trigger a final scan without an exercise step', async (t) => {
  const input = await fixture(t);
  const environment = { ...input.environment, evidenceDir: join(input.tree, 'missing', 'evidence') };
  const result = await runFeatureSession({ ...input, environment });

  assert.deepEqual(result.steps, {});
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0] ?? '', /^Driver run failed: ENOENT/);
  assert.deepEqual(result.artifacts, []);
  assert.equal('observed' in result, false);
  assert.equal(result.matchedBefore, false);
});
