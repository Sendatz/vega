import assert from 'node:assert/strict';
import test from 'node:test';
import { scenario } from './work-exception-base.test.fixture.js';

test('a real trunk that contains the head still records the merge', async (t) => {
  const { c, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/main', c);
  const { seen, stage } = await observe('main');
  assert.equal(seen.headIsAncestorOfTrunk, true);
  assert.equal(seen.verdictValid?.valid, false);
  assert.equal(stage, 'merged');
});
