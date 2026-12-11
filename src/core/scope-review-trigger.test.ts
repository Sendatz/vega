import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateScopeReviewTrigger } from './scope-review-trigger.js';

const task = {
  taskId: 'task-7',
  title: 'Add retry to fetch',
  changedFiles: ['src/fetch.ts', 'src/retry.ts'],
  changedLineCount: 11,
  maxDiffLines: 10,
};

function promptFor(input: Parameters<typeof evaluateScopeReviewTrigger>[0]): string {
  const result = evaluateScopeReviewTrigger(input);
  assert.ok(result.action === 'needs-ai-scope-review');
  return result.prompt;
}

test('passes a within-budget task without a review prompt', () => {
  const result = evaluateScopeReviewTrigger({ ...task, changedLineCount: 10 });
  assert.deepEqual(result, {
    action: 'pass',
    budget: { verdict: 'pass', outOfScopeFiles: [], lineBudgetExceeded: false, reasons: [] },
  });
});

test('requests an AI scope review when only the line budget is exceeded', () => {
  const input = { ...task, expectedResult: 'Failed requests retry twice' };
  const result = evaluateScopeReviewTrigger(input);
  assert.ok(result.action === 'needs-ai-scope-review');
  assert.equal(result.budget.lineBudgetExceeded, true);
  for (const expected of [
    'task-7',
    'Add retry to fetch',
    'Expected result: Failed requests retry twice',
    'changed lines 11 exceed budget 10',
    'src/fetch.ts',
    'src/retry.ts',
    '`approve`',
    '`split`',
    'suggested split',
  ]) {
    assert.ok(result.prompt.includes(expected), `prompt is missing ${expected}`);
  }
  assert.equal(promptFor(input), result.prompt);
});

test('omits the expected result line when none is provided', () => {
  const prompt = promptFor(task);
  assert.doesNotMatch(prompt, /Expected result|undefined/);
});

test('blocks path violations without offering an AI override', () => {
  for (const paths of [{ forbiddenPaths: ['src/retry.ts'] }, { allowedPaths: ['src/fetch.ts'] }]) {
    for (const changedLineCount of [10, 11]) {
      const result = evaluateScopeReviewTrigger({ ...task, ...paths, changedLineCount });
      assert.equal(result.action, 'block');
      assert.equal('prompt' in result, false);
      assert.equal(result.budget.outOfScopeFiles.length, 1);
    }
  }
});
