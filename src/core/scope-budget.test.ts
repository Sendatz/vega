import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTaskScope } from './scope-budget.js';

test('passes files matched by allowedPaths globs, exact paths, and directory prefixes', () => {
  const result = evaluateTaskScope({
    changedFiles: ['src/core/a.ts', 'README.md', 'docs/guide/intro.md'],
    changedLineCount: 3,
    allowedPaths: ['src/**/*.ts', 'README.md', 'docs/'],
  });
  assert.deepEqual(result, { verdict: 'pass', outOfScopeFiles: [], lineBudgetExceeded: false, reasons: [] });
});

test('blocks forbidden files even when they are also allowed', () => {
  const result = evaluateTaskScope({
    changedFiles: ['src\\secrets\\key.ts', 'src/app.ts'],
    changedLineCount: 1,
    allowedPaths: ['src/'],
    forbiddenPaths: ['src/secrets/'],
  });
  assert.equal(result.verdict, 'block');
  assert.deepEqual(result.outOfScopeFiles, [{ file: 'src/secrets/key.ts', reason: 'forbidden' }]);
  assert.equal(result.reasons.length, 1);
});

test('blocks every file when allowedPaths is empty', () => {
  const result = evaluateTaskScope({ changedFiles: ['b', 'a'], changedLineCount: 0, allowedPaths: [] });
  assert.equal(result.verdict, 'block');
  assert.deepEqual(result.outOfScopeFiles, [
    { file: 'a', reason: 'not-allowed' },
    { file: 'b', reason: 'not-allowed' },
  ]);
});

test('deduplicates and sorts files by canonical path', () => {
  const filesFor = (changedFiles: readonly string[]) =>
    evaluateTaskScope({ changedFiles, changedLineCount: 0, allowedPaths: [] })
      .outOfScopeFiles.map(({ file }) => file);
  assert.deepEqual(filesFor(['./b', 'a', 'b']), ['a', 'b']);
  assert.deepEqual(filesFor(['./../x', '../x']), ['../x']);
});

test('blocks only when changed lines exceed the budget', () => {
  const atLimit = evaluateTaskScope({ changedFiles: [], changedLineCount: 10, maxDiffLines: 10 });
  assert.equal(atLimit.verdict, 'pass');
  assert.equal(atLimit.lineBudgetExceeded, false);
  const overLimit = evaluateTaskScope({ changedFiles: [], changedLineCount: 11, maxDiffLines: 10 });
  assert.equal(overLimit.verdict, 'block');
  assert.equal(overLimit.lineBudgetExceeded, true);
  assert.equal(overLimit.reasons.length, 1);
});

test('throws on invalid line counts and budgets', () => {
  for (const changedLineCount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => evaluateTaskScope({ changedFiles: [], changedLineCount }), /changedLineCount/);
  }
  for (const maxDiffLines of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluateTaskScope({ changedFiles: [], changedLineCount: 0, maxDiffLines }), /maxDiffLines/);
  }
  for (const hardMaxDiffLines of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluateTaskScope({ changedFiles: [], changedLineCount: 0, hardMaxDiffLines }), /hardMaxDiffLines/);
  }
  assert.throws(
    () => evaluateTaskScope({ changedFiles: [], changedLineCount: 0, maxDiffLines: 10, hardMaxDiffLines: 9 }),
    /hardMaxDiffLines \(9\) must be >= maxDiffLines \(10\)/,
  );
  for (const failedVerdicts of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluateTaskScope({ changedFiles: [], changedLineCount: 0, failedVerdicts }), /failedVerdicts/);
  }
});

test('flags hardLineBudgetExceeded above hardMaxDiffLines and retryBudgetBlocked after two failed reviews', () => {
  const withinHard = evaluateTaskScope({
    changedFiles: [],
    changedLineCount: 15,
    maxDiffLines: 10,
    hardMaxDiffLines: 15,
    failedVerdicts: 1,
  });
  assert.equal(withinHard.verdict, 'block');
  assert.equal(withinHard.lineBudgetExceeded, true);
  assert.equal(withinHard.hardLineBudgetExceeded, undefined);
  assert.equal(withinHard.retryBudgetBlocked, undefined);
  assert.deepEqual(withinHard.reasons, ['changed lines 15 exceed budget 10']);

  const overHard = evaluateTaskScope({
    changedFiles: [],
    changedLineCount: 16,
    maxDiffLines: 10,
    hardMaxDiffLines: 15,
  });
  assert.equal(overHard.verdict, 'block');
  assert.equal(overHard.lineBudgetExceeded, true);
  assert.equal(overHard.hardLineBudgetExceeded, true);
  assert.deepEqual(overHard.reasons, ['changed lines 16 exceed hard ceiling 15 (split required)']);

  const retryBlocked = evaluateTaskScope({
    changedFiles: [],
    changedLineCount: 11,
    maxDiffLines: 10,
    hardMaxDiffLines: 15,
    failedVerdicts: 2,
  });
  assert.equal(retryBlocked.verdict, 'block');
  assert.equal(retryBlocked.lineBudgetExceeded, true);
  assert.equal(retryBlocked.retryBudgetBlocked, true);
  assert.deepEqual(retryBlocked.reasons, [
    'changed lines 11 exceed budget 10 after 2 failed reviews (split or narrow required)',
  ]);
});
