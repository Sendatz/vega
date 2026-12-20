import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task run-checks adds no scope review advisory within the line budget', async (t) => {
  const { runChecks } = await makeCheckedTask(t);

  for (const budget of [[], ['--max-diff-lines', '7']]) {
    const text = await runChecks(...budget);
    assert.match(text, /Checks passed/);
    assert.doesNotMatch(text, /Scope review/);
    assert.equal(Object.hasOwn(JSON.parse(await runChecks(...budget, '--json')), 'scopeReview'), false);
  }
});
