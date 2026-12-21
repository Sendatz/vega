import assert from 'node:assert/strict';

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { classifyTestExecution } from './test-evidence.js';

import { cacheDirectory, node22, point, specStatusWithFiles, totals } from './test-evidence.test.fixture.js';

test('never counts a Node 22 TAP suite as an executed test', () => {
  const emptySuite = ['# Subtest: arithmetic', ...point('', 'ok 1 - arithmetic', 'suite')];
  const skippedSuite = [
    '# Subtest: arithmetic',
    '    # Subtest: adds values',
    ...point('    ', 'ok 1 - adds values # SKIP', 'test'),
    '    1..1',
    ...point('', 'ok 2 - arithmetic', 'suite'),
  ];
  const fileLoad = ['# Subtest: file-load.test.mjs', ...point('', 'ok 1 - file-load.test.mjs', 'test')];

  assert.equal(node22('TAP version 13', ...emptySuite, '1..1', ...totals('#', 0, 1, 0, 0)), 'not-run');
  assert.equal(node22('TAP version 13', ...skippedSuite, '1..1', ...totals('#', 1, 1, 0, 1)), 'skipped');
  assert.equal(node22('TAP version 13', ...fileLoad, '1..1', ...totals('#', 1, 0, 1, 0)), 'unknown');
  assert.equal(node22('TAP version 13', ...emptySuite, ...fileLoad, '1..2', ...totals('#', 1, 1, 1, 0)), 'unknown');
  assert.equal(node22('TAP version 13', ...fileLoad, ...skippedSuite, '1..2', ...totals('#', 2, 1, 1, 1)), 'unknown');
  assert.equal(node22('TAP version 13', ...emptySuite, '1..1', ...totals('#', 1, 1, 1, 0)), 'unknown');
});

test('never counts a Node 22 spec suite line as an executed test', () => {
  const emptySuite = ['✔ arithmetic (0.227208ms)'];
  const skippedSuite = ['▶ arithmetic', '  ﹣ adds values (0.245333ms) # SKIP', '✔ arithmetic (0.658833ms)'];
  const nestedEmptySuite = ['▶ arithmetic', '  ✔ addition (0.084ms)', '✔ arithmetic (1.287083ms)'];
  const fileLoad = ['✔ file-load.test.mjs (26.479541ms)'];

  assert.equal(node22(...emptySuite, ...totals('ℹ', 0, 1, 0, 0)), 'not-run');
  assert.equal(node22(...skippedSuite, ...totals('ℹ', 1, 1, 0, 1)), 'skipped');
  assert.equal(node22(...fileLoad, ...totals('ℹ', 1, 0, 1, 0)), 'unknown');
  assert.equal(node22(...emptySuite, ...fileLoad, ...totals('ℹ', 1, 1, 1, 0)), 'unknown');
  assert.equal(node22(...fileLoad, ...skippedSuite, ...totals('ℹ', 2, 1, 1, 1)), 'unknown');
  assert.equal(node22(...nestedEmptySuite, ...fileLoad, ...totals('ℹ', 1, 2, 1, 0)), 'unknown');
});

test('counts a genuine nested Node 22 execution in TAP and spec output', () => {
  assert.equal(node22(
    'TAP version 13',
    '# Subtest: arithmetic',
    '    # Subtest: addition',
    '        # Subtest: adds values',
    ...point('        ', 'ok 1 - adds values', 'test'),
    '        # Subtest: later',
    ...point('        ', 'ok 2 - later # SKIP', 'test'),
    '        1..2',
    ...point('    ', 'ok 1 - addition', 'suite'),
    '    1..1',
    ...point('', 'ok 1 - arithmetic', 'suite'),
    '1..1',
    ...totals('#', 2, 2, 1, 1),
  ), 'success');
  assert.equal(node22(
    '▶ arithmetic',
    '  ▶ addition',
    '    ✔ adds values (0.293ms)',
    '    ﹣ later (0.065625ms) # SKIP',
    '  ✔ addition (0.763708ms)',
    '✔ arithmetic (1.029334ms)',
    ...totals('ℹ', 2, 2, 1, 1),
  ), 'success');
});

test('counts a Node 22 assertion named /health but not a real filename', () => {
  const tapReport = (name: string) => [
    'TAP version 13',
    `# Subtest: ${name}`,
    ...point('', `ok 1 - ${name}`, 'test'),
    '1..1',
    ...totals('#', 1, 0, 1, 0),
  ];
  const specReport = (name: string) => [`✔ ${name} (0.359792ms)`, ...totals('ℹ', 1, 0, 1, 0)];
  for (const report of [tapReport, specReport]) {
    for (const name of ['/health', '/api/v1/users']) assert.equal(node22(...report(name)), 'success', name);
    for (const name of ['route.test.mjs', '/repo/test/route.test.mjs']) assert.equal(node22(...report(name)), 'unknown', name);
  }
});

test('treats a Node point naming a file under the execution root as a file load', async (context) => {
  const base = await cacheDirectory(context);
  const root = join(base, 'root');
  const cwd = join(root, 'client');
  mkdirSync(join(cwd, 'checks'), { recursive: true });
  mkdirSync(join(cwd, 'api'));
  mkdirSync(join(base, 'outside'));
  for (const file of ['load', 'checks/load', 'a#b', '../shared']) writeFileSync(join(cwd, file), '');
  writeFileSync(join(base, 'secret'), '');
  writeFileSync(join(base, 'outside', 'secret'), '');
  symlinkSync(join(base, 'outside'), join(cwd, 'escape'));
  symlinkSync('load', join(cwd, 'alias'));
  const workspace = { cwd, root };
  const tapReport = (name: string) => [
    'TAP version 13',
    ...point('', `ok 1 - ${name.replaceAll('#', '\\#')}`, 'test'),
    '1..1',
    ...totals('#', 1, 0, 1, 0),
  ];
  const specReport = (name: string) => [`✔ ${name} (0.359792ms)`, ...totals('ℹ', 1, 0, 1, 0)];
  const statusIn = (lines: readonly string[]) =>
    classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '', workspace }).status;

  for (const report of [tapReport, specReport]) {
    for (const name of ['load', 'checks/load', 'a#b', '../shared', join(cwd, 'load'), 'alias', 'escape/secret', 'escape/absent']) {
      assert.equal(statusIn(report(name)), 'unknown', name);
    }
    for (const name of ['/health', 'api/ping', 'api', 'checks', '../../secret', join(base, 'secret'), 'checks/load/more']) {
      assert.equal(statusIn(report(name)), 'success', name);
    }
    assert.equal(node22(...report('load')), 'success');
  }
  assert.equal(statusIn([
    'TAP version 13',
    ...point('', 'ok 1 - load', 'test'),
    ...point('', 'ok 2 - rejects bad input', 'test'),
    '1..2',
    ...totals('#', 2, 0, 2, 0),
  ]), 'success');
  assert.equal(statusIn(['✔ load (1.5ms)', '✔ rejects bad input (0.5ms)', ...totals('ℹ', 2, 0, 2, 0)]), 'success');
  assert.equal(statusIn([
    '▶ arithmetic',
    '  ✔ load (0.084ms)',
    '✔ arithmetic (1.287ms)',
    ...totals('ℹ', 1, 1, 1, 0),
  ]), 'success');
});

test('does not count a Node 22 spec suite closing line as a file load or a test', () => {
  const suite = (child: string) => ['▶ routes.mjs', '  ▶ inner', `    ${child}`, '  ✔ inner (0.7ms)', '✔ routes.mjs (1.0ms)'];
  const passing = suite('✔ /health (0.2ms)');
  const skipped = suite('﹣ /health (0.1ms) # SKIP');
  const todoSuite = passing.map((line) => (line.startsWith('  ✔ inner') ? `${line} # later` : line));
  const laterEmpty = ['✔ routes.mjs (0.1ms)'];
  const fileLoad = ['✔ file-load.test.mjs (26.4ms)'];

  assert.equal(node22(...passing, ...totals('ℹ', 1, 2, 1, 0)), 'success');
  assert.equal(node22(...todoSuite, ...totals('ℹ', 1, 2, 1, 0)), 'success');
  assert.equal(node22(...skipped, ...fileLoad, ...totals('ℹ', 2, 2, 1, 1)), 'unknown');
  assert.equal(node22(...skipped, ...laterEmpty, ...totals('ℹ', 2, 3, 1, 1)), 'unknown');
});

test('does not count an empty nested Node 22 spec suite named like a file as a file load', () => {
  const suite = (child: string) => [
    '▶ arithmetic', '  ✔ unimplemented.mjs (0.102ms)', child, '✔ arithmetic (0.581ms)',
  ];
  const passing = suite('  ✔ /health (0.108ms)');
  const skipped = suite('  ﹣ /health (0.114ms) # SKIP');
  const emptyOnly = ['▶ arithmetic', '  ✔ unimplemented.mjs (0.109ms)', '✔ arithmetic (0.381ms)'];
  const fileLoad = ['✔ load.mjs (19.7ms)'];

  assert.equal(node22(...passing, ...totals('ℹ', 1, 2, 1, 0)), 'success');
  assert.equal(node22(...passing, ...fileLoad, ...totals('ℹ', 2, 2, 2, 0)), 'success');
  assert.equal(node22(...skipped, ...totals('ℹ', 1, 2, 0, 1)), 'skipped');
  assert.equal(node22(...skipped, ...fileLoad, ...totals('ℹ', 2, 2, 1, 1)), 'unknown');
  assert.equal(node22(...emptyOnly, ...totals('ℹ', 0, 2, 0, 0)), 'not-run');
  assert.equal(node22(...emptyOnly, ...fileLoad, ...totals('ℹ', 1, 2, 1, 0)), 'unknown');
});

test('counts a passing Node 22 spec parent test only when its report has no suites', () => {
  const parent = (closer = '✔ /health (0.478ms)') => ['▶ /health', '  ﹣ optional (0.199ms) # SKIP', closer];
  const fileLoad = ['✔ load.mjs (19.4ms)'];
  const counts = totals('ℹ', 2, 0, 1, 1);
  const withoutSuites = counts.filter((line) => !line.startsWith('ℹ suites'));
  const withSuiteLines = (...suites: readonly string[]) =>
    counts.flatMap((line) => (line.startsWith('ℹ suites') ? suites : [line]));
  const emptySuite = ['✔ arithmetic (0.2ms)', ...totals('ℹ', 0, 1, 0, 0)];

  assert.equal(node22(...parent(), ...counts), 'success');
  assert.equal(node22(...parent(), ...fileLoad, ...totals('ℹ', 3, 0, 2, 1)), 'success');
  assert.equal(node22(...parent(), ...withoutSuites), 'unknown');
  assert.equal(node22(...parent(), ...totals('ℹ', 2, 1, 1, 1)), 'unknown');
  assert.equal(node22(...parent(), ...withSuiteLines('ℹ suites 0', 'ℹ suites 0')), 'unknown');
  assert.equal(node22(...parent(), ...withSuiteLines('ℹ suites 1', 'ℹ suites 0')), 'unknown');
  assert.equal(node22(...parent(), ...withSuiteLines('ℹ suites none')), 'unknown');
  assert.equal(node22(...parent('✔ /health (0.443ms) # TODO'), ...counts), 'unknown');
  assert.equal(node22(...parent('✔ routes.mjs (0.4ms)'), ...counts), 'unknown');
  assert.equal(node22(...parent(), ...totals('ℹ', 1, 0, 0, 1)), 'skipped');
  assert.equal(node22(...fileLoad, ...totals('ℹ', 1, 0, 1, 0)), 'unknown');
  assert.equal(node22(...parent(), ...totals('ℹ', 2, 1, 1, 1), ...fileLoad, ...totals('ℹ', 2, 0, 1, 1)), 'unknown');
  assert.equal(node22(...emptySuite, ...parent(), ...counts), 'unknown');
});

test('keeps timing-like text inside a Node 22 spec file load name', async (context) => {
  const file = ' load (10ms) #1 ';
  assert.equal(await specStatusWithFiles(context, [file], [`✔ ${file} (27.980791ms)`, ...totals('ℹ', 1, 0, 1, 0)]), 'unknown');
});

test('reads a top-level Node 22 spec file load name before its directive-like text', async (context) => {
  const emptySuite = '✔ queue (0.297542ms)';
  for (const file of ['load # TODO item', 'load # SKIP item', ' load (1ms) # TODO ', 'load # SKIP (2ms)']) {
    const report = [emptySuite, `✔ ${file} (25.119584ms)`, ...totals('ℹ', 1, 1, 1, 0)];
    assert.equal(await specStatusWithFiles(context, [file], report), 'unknown', file);
    assert.equal(await specStatusWithFiles(context, [file], ['✔ /health (0.2ms)', ...report.slice(1, 2), ...totals('ℹ', 2, 0, 2, 0)]), 'success', file);
  }
  for (const directive of ['TODO', 'SKIP']) {
    const marked = `✔ later (0.2ms) # ${directive}`;
    const counts = ['ℹ tests 2', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 1'];
    assert.equal(await specStatusWithFiles(context, [], [marked, ...counts]), 'unknown', directive);
    assert.equal(await specStatusWithFiles(context, [`later # ${directive}`], ['✔ /health (0.2ms)', marked, ...counts]), 'success', directive);
  }
});

test('requires a numeric duration to complete a Node 22 spec point', () => {
  const statusOfPoint = (...lines: readonly string[]) => node22(...lines, ...totals('ℹ', 1, 0, 1, 0));
  for (const lines of [['✔ x', ' (12.3ms)'], ['✔ /health'], ['✔ /health (soon ms)'], ['✔ /health (1ms) trailing']]) {
    assert.equal(statusOfPoint(...lines), 'unknown', lines.join('\n'));
  }
  for (const line of ['✔ /health (2ms)', '✔ /health (0.25ms)', '✔ /health (0.25ms) # reason']) {
    assert.equal(statusOfPoint(line), 'success', line);
  }
});
