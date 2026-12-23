import assert from 'node:assert/strict';

import test from 'node:test';

import { classifyTestExecution } from './test-evidence.js';

import { node22, oneTestReport, printedPoints, specStatusWithFiles, tap, totals } from './test-evidence.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

test('does not join adjacent Node 22 spec tests that together spell a file name', posixOnly, async (context) => {
  const report = ['✔ a (1ms)', '✔ b (2ms)', ...totals('ℹ', 2, 0, 2, 0)];
  assert.equal(await specStatusWithFiles(context, ['a (1ms)\n✔ b'], report), 'success');
  const many = Array.from({ length: 300 }, (_, index) => `✔ case ${index} (1ms)`);
  assert.equal(await specStatusWithFiles(context, [], [...many, ...totals('ℹ', 300, 0, 300, 0)]), 'success');
});

test('keeps a Node 22 spec point followed by unrelated output', async (context) => {
  const report = ['✔ /health (0.2ms)', 'request finished (3ms)', ...totals('ℹ', 1, 0, 1, 0)];
  assert.equal(await specStatusWithFiles(context, [], report), 'success');
});

test('closes a Node 22 spec suite by its complete name', () => {
  const name = ' plain (1ms) # sample ';
  const report = (child: string, directive = '') => [`▶ ${name}`, `  ${child}`, `✔ ${name} (0.5ms)${directive}`];
  const passing = '✔ /health (0.2ms)';
  assert.equal(node22(...report(passing), ...totals('ℹ', 1, 1, 1, 0)), 'success');
  assert.equal(node22(...report(passing, ' # TODO'), ...totals('ℹ', 1, 1, 1, 0)), 'success');
  assert.equal(node22(...report('﹣ pending (0.1ms) # SKIP'), ...totals('ℹ', 1, 1, 0, 1)), 'skipped');
});

test('keeps a Node 22 spec point that only a longer file name would cover', posixOnly, async (context) => {
  const report = ['✔ a (1ms)', 'b (2ms)', '✔ c (3ms)', ...totals('ℹ', 2, 0, 2, 0)];
  assert.equal(await specStatusWithFiles(context, ['a (1ms)\nb', 'a (1ms)\nb (2ms)\n✔ c'], report), 'success');
});

test('counts two empty Node 22 spec loads with one normalized name beside a longer file that covers both', posixOnly, async (context) => {
  const pairs = [
    ['a\x1b[31mb\nend', 'ab\nend', 'ab\nend'],
    ['a\nb\nend', 'a\r\nb\nend', 'a\nb\nend'],
  ] as const;
  for (const [first, second, printedName] of pairs) {
    // The longer name is both printed load lines after ANSI codes and carriage returns are removed.
    const longer = `${printedName} (9ms)\n✔ ${printedName}`;
    const loads = ['✔ printed (1ms)', `✔ ${first} (9ms)`, `✔ ${second} (9ms)`];
    const report = [...loads, ...totals('ℹ', 2, 0, 2, 0)];
    assert.equal(await specStatusWithFiles(context, [first, second], report), 'unknown', first);
    assert.equal(await specStatusWithFiles(context, [first, second, longer], report), 'unknown', first);
    const withTest = [...loads, '✔ genuine (2ms)', ...totals('ℹ', 3, 0, 3, 0)];
    assert.equal(await specStatusWithFiles(context, [first, second, longer], withTest), 'success', first);
  }
});

test('does not count a bare Node 22 spec checkmark line as a load without a matching file', async (context) => {
  const report = ['✔ ', 'end (9ms)', '✔ /health (0.2ms)', ...totals('ℹ', 1, 0, 1, 0)];
  assert.equal(await specStatusWithFiles(context, [], report), 'success');
});

test('keeps unresolved Node spec loads out of a report completed before them', async (context) => {
  for (const count of [7, 8, 9, 10]) {
    const noisy = [...printedPoints(count), ...oneTestReport];
    assert.equal(await specStatusWithFiles(context, [], [...oneTestReport, ...noisy]), 'success', `pair ${count}`);
    assert.equal(await specStatusWithFiles(context, [], [...oneTestReport, ...printedPoints(count)]), 'success', `post ${count}`);
  }
  assert.equal(await specStatusWithFiles(context, [], [...printedPoints(10), ...oneTestReport]), 'unknown');
});

test('treats a startup failure with an empty message as not run', () => {
  assert.deepEqual(
    classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 1 }), stderr: '', startupFailure: '' }),
    { status: 'not-run' },
  );
});
