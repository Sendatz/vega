import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task next preserves the original prompt file labels for renames and Unicode names', async (t) => {
  const { runChecks, runNext, renameScopeFiles } = await makeCheckedTask(t);
  renameScopeFiles();

  const original = JSON.parse(await runChecks('--max-diff-lines', '1', '--json'));
  assert.equal(original.scopeReview.action, 'needs-ai-scope-review');
  assert.match(original.scopeReview.budget.reasons[0], /changed lines \d+ exceed budget 1/);
  assert.ok(original.scopeReview.prompt.includes('old.txt => new.txt'));
  assert.ok(original.scopeReview.prompt.includes('例.txt'));

  const nextJson = JSON.parse(await runNext('--json'));
  const action = nextJson.find((entry: { id: string }) => entry.id === 'task-1');
  assert.ok(action.kickoff.includes(original.scopeReview.prompt));

  const nextText = await runNext();
  assert.ok(nextText.includes(original.scopeReview.prompt));
});
