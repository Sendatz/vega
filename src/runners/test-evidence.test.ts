import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { classifyTestExecution } from './test-evidence.js';

const tap = (counts: { tests: number; pass: number; fail?: number; skipped?: number; cancelled?: number; todo?: number }) => [
  'TAP version 13',
  ...(counts.pass > 0 ? [
    '# Subtest: behavioral case',
    'ok 1 - behavioral case',
    '  ---',
    '  duration_ms: 0.1',
    "  type: 'test'",
    '  ...',
  ] : []),
  '1..1',
  `# tests ${counts.tests}`,
  '# suites 0',
  `# pass ${counts.pass}`,
  `# fail ${counts.fail ?? 0}`,
  `# cancelled ${counts.cancelled ?? 0}`,
  `# skipped ${counts.skipped ?? 0}`,
  `# todo ${counts.todo ?? 0}`,
  '',
].join('\n');

test('classifies TAP pass, skip, failure, and non-execution counts from machine-readable output', () => {
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 1 }), stderr: '' }), {
    status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, skipped: 1 }), stderr: '' }), {
    status: 'skipped', format: 'tap', total: 1, passed: 0, failed: 0, skipped: 1, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, todo: 1 }), stderr: '' }), {
    status: 'skipped', format: 'tap', total: 1, passed: 0, failed: 0, skipped: 1, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 2, pass: 1, fail: 1 }), stderr: '' }), {
    status: 'failure', format: 'tap', total: 2, passed: 1, failed: 1, skipped: 0, cancelled: 0,
  });
  assert.equal(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, cancelled: 1 }), stderr: '' }).status, 'failure');
});

test('classifies Node spec reporter execution counts and a passing test result', () => {
  const stdout = [
    '✔ calc behavior (0.211167ms)',
    'ℹ tests 1',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 26.666292',
    '',
  ].join('\n');
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }), {
    status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
});

test('rejects count summaries without a valid executed test result as positive evidence', () => {
  const framedCountsOnly = [
    'TAP version 13',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const unframedCounts = framedCountsOnly.split('\n').slice(2).join('\n');
  for (const stdout of [framedCountsOnly, unframedCounts, `${tap({ tests: 1, pass: 1 })}# fail -1\n`]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('rejects Node file-load fallback results as positive evidence', () => {
  const tapFileFallback = [
    'TAP version 13',
    '# Subtest: no-assertion.mjs',
    'ok 1 - no-assertion.mjs',
    '  ---',
    '  duration_ms: 17.9',
    "  type: 'test'",
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const specFileFallback = [
    '✔ no-assertion.mjs (18.525ms)',
    'ℹ tests 1',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    '',
  ].join('\n');
  for (const stdout of [tapFileFallback, specFileFallback]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('classifies absent, partial, startup, and nonzero command evidence without positive execution', () => {
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: '', stderr: '' }), { status: 'unknown' });
  assert.deepEqual(classifyTestExecution({ exitCode: 1, stdout: '', stderr: '' }), { status: 'failure' });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: '', stderr: '', startupFailure: 'spawn failed' }), { status: 'not-run' });
  assert.equal(classifyTestExecution({ exitCode: 0, stdout: 'TAP version 13\n# tests 1\n', stderr: '' }).status, 'unknown');
});

test('classifies supported Jest and Vitest execution summaries', () => {
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 passed, 1 total\n',
  }).status, 'success');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 skipped, 1 total\n',
  }).status, 'skipped');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 failed, 1 passed, 2 total\n',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 passed (1)\n', stderr: '',
  }).status, 'success');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 skipped (1)\n', stderr: '',
  }).status, 'skipped');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 failed | 1 passed (2)\n', stderr: '',
  }).status, 'failure');
});

test('rejects incomplete or contradictory TAP summaries as positive evidence', () => {
  const partial = 'TAP version 13\n# tests 1\n# pass 1\n';
  const bare = '# pass 1\n';
  const contradictory = tap({ tests: 1, pass: 1, skipped: 1 });
  const fragmented = [
    'TAP version 13',
    '# tests 1',
    'noise between count lines',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  for (const stdout of [partial, bare, contradictory, fragmented]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: 'TAP version 13\n# tests 1\n# suites 0\n',
    stderr: '# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
  }).status, 'unknown');
});

test('rejects incomplete or contradictory Jest and Vitest summaries as positive evidence', () => {
  for (const stdout of [
    'Tests:       1 passed\n',
    'Tests:       2 passed, 1 total\n',
    '      Tests  1 passed\n',
    '      Tests  1 passed | 1 skipped (1)\n',
    'Tests:       1 passed, 1 total, 1 flaky\n',
    '      Tests  1 passed | 1 total (1)\n',
  ]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('failure evidence dominates passing, duplicate, and mixed reporter summaries', () => {
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: 'Tests:       1 passed, 1 total\nTests:       1 failed, 1 total\n',
    stderr: '',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: `${tap({ tests: 1, pass: 1 })}Tests:       1 failed, 1 total\n`,
    stderr: '',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: `${tap({ tests: 1, pass: 1 })}${tap({ tests: 1, pass: 0, skipped: 1 })}`,
    stderr: '',
  }).status, 'unknown');
});

test('duplicate consistent summaries do not multiply execution counts', () => {
  const output = tap({ tests: 2, pass: 1, skipped: 1 });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: `${output}${output}`, stderr: '' }), {
    status: 'success', format: 'tap', total: 2, passed: 1, failed: 0, skipped: 1, cancelled: 0,
  });
});

test('counts a passing assertion named after a route but not a file-load result', () => {
  const report = (name: string) => [
    'TAP version 13',
    `# Subtest: ${name}`,
    `ok 1 - ${name}`,
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const statusOfName = (name: string) => classifyTestExecution({ exitCode: 0, stdout: report(name), stderr: '' }).status;
  assert.equal(statusOfName('GET /health'), 'success');
  for (const name of ['no-assertion.mjs', 'test/no-assertion.mjs', '/repo/test/empty.test.js', 'test\\empty.test.ts']) {
    assert.equal(statusOfName(name), 'unknown', name);
  }
});

test('accepts the npm script banner before TAP but not other preambles or contradictory counts', () => {
  const banner = '\n> fixture@1.0.0 test\n> node --test --test-reporter=tap assert.test.js\n\n';
  const passing = tap({ tests: 1, pass: 1 });
  const statusOfOutput = (stdout: string) => classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status;
  assert.equal(statusOfOutput(`${banner}${passing}`), 'success');
  assert.equal(statusOfOutput(`${banner.replaceAll('\n', '\r\n')}${passing}`), 'success');
  for (const stdout of [
    `garbage\n${passing}`,
    `${banner}garbage\n${passing}`,
    `> fixture@1.0.0 test\n${passing}`,
    `${banner}${tap({ tests: 1, pass: 1, skipped: 1 })}`,
    `${banner}${passing}# fail -1\n`,
  ]) {
    assert.equal(statusOfOutput(stdout), 'unknown', stdout);
  }
});

const point = (indent: string, result: string, type: 'suite' | 'test') => [
  `${indent}${result}`,
  `${indent}  ---`,
  `${indent}  duration_ms: 0.25`,
  `${indent}  type: '${type}'`,
  `${indent}  ...`,
];

const totals = (marker: '#' | 'ℹ', tests: number, suites: number, pass: number, skipped: number) => [
  `${marker} tests ${tests}`,
  `${marker} suites ${suites}`,
  `${marker} pass ${pass}`,
  `${marker} fail 0`,
  `${marker} cancelled 0`,
  `${marker} skipped ${skipped}`,
  `${marker} todo 0`,
  `${marker} duration_ms 40.1`,
  '',
];

const node22 = (...lines: readonly string[]) => classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '' }).status;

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

test('treats a Node point naming a file under the execution root as a file load', (context) => {
  const base = mkdtempSync(join(tmpdir(), 'svega-test-evidence-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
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

const specStatusWithFiles = (context: TestContext, files: readonly string[], lines: readonly string[]) => {
  const root = mkdtempSync(join(tmpdir(), 'svega-test-evidence-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) writeFileSync(join(root, file), '');
  return classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '', workspace: { cwd: root, root } }).status;
};

test('keeps timing-like text inside a Node 22 spec file load name', (context) => {
  const file = ' load (10ms) #1 ';
  assert.equal(specStatusWithFiles(context, [file], [`✔ ${file} (27.980791ms)`, ...totals('ℹ', 1, 0, 1, 0)]), 'unknown');
});

test('reads a top-level Node 22 spec file load name before its directive-like text', (context) => {
  const emptySuite = '✔ queue (0.297542ms)';
  for (const file of ['load # TODO item', 'load # SKIP item', ' load (1ms) # TODO ', 'load # SKIP (2ms)']) {
    const report = [emptySuite, `✔ ${file} (25.119584ms)`, ...totals('ℹ', 1, 1, 1, 0)];
    assert.equal(specStatusWithFiles(context, [file], report), 'unknown', file);
    assert.equal(specStatusWithFiles(context, [file], ['✔ /health (0.2ms)', ...report.slice(1, 2), ...totals('ℹ', 2, 0, 2, 0)]), 'success', file);
  }
  for (const directive of ['TODO', 'SKIP']) {
    const marked = `✔ later (0.2ms) # ${directive}`;
    const counts = ['ℹ tests 2', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 1'];
    assert.equal(specStatusWithFiles(context, [], [marked, ...counts]), 'unknown', directive);
    assert.equal(specStatusWithFiles(context, [`later # ${directive}`], ['✔ /health (0.2ms)', marked, ...counts]), 'success', directive);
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

const suiteFile = (name: string, child: string) =>
  `const { describe, it } = require('node:test'); describe(${JSON.stringify(name)}, () => { ${child} });`;
const passingChild = "it('/health', () => {});";
const skippedChild = "it.skip('pending', () => {});";

const realSpecExecution = (context: TestContext, files: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), 'svega-test-evidence-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(root, name), contents);
  return (...args: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter', 'spec', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.equal(status, 0, stdout + stderr);
    return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
  };
};

const realSpecRun = (context: TestContext, files: Readonly<Record<string, string>>) => {
  const execute = realSpecExecution(context, files);
  return (...args: readonly string[]) => execute(...args).status;
};

test('does not count the first line of a Node 22 spec file load name split by a line feed', (context) => {
  const run = realSpecRun(context, { 'x\n': '', 'health.cjs': suiteFile('routes', passingChild) });
  assert.equal(run('x\n'), 'unknown');
  assert.equal(run('x\n', 'health.cjs'), 'success');
});

test('counts a multiline Node 22 spec file load once when its first line looks like a finished test', (context) => {
  const names = ['load (1ms)\n', 'load (2.45ms)\nnext', 'load (4ms) # text\nend', 'load (1ms) # TODO\n\nmiddle (2ms)\nend'];
  const run = realSpecRun(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
    'timed.cjs': "require('node:test')('load (1ms)', () => {});",
    'several.cjs': "const test = require('node:test'); for (const name of ['a (1ms)', 'b', 'c (2.5ms) # x']) test(name, () => {});",
  });
  for (const name of names) {
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'health.cjs'), 'success', name);
  }
  assert.equal(run('timed.cjs'), 'success');
  assert.equal(run('several.cjs'), 'success');
});

test('reads no count or point from inside a split Node 22 spec file load name', (context) => {
  const names = [
    'measure (14ms)\nℹ tests archived\nend',
    'measure (14ms)\nℹ tests archived\nend',
    'notes\nℹ tests archived',
    'load (1ms)\n✔ second',
    'load (1ms)\n▶ second',
    'load (1ms)\n✖ second (2ms)\n﹣ third',
    'plain\n✔ second',
  ];
  const run = realSpecRun(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
    'several.cjs': "const test = require('node:test'); test('parent', async (t) => { await t.test('child', () => {}); }); test('other', () => {});",
  });
  for (const name of names) {
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'health.cjs'), 'success', name);
    assert.equal(run(name, 'several.cjs'), 'success', name);
  }
});

test('does not join adjacent Node 22 spec tests that together spell a file name', (context) => {
  const report = ['✔ a (1ms)', '✔ b (2ms)', ...totals('ℹ', 2, 0, 2, 0)];
  assert.equal(specStatusWithFiles(context, ['a (1ms)\n✔ b'], report), 'success');
  const many = Array.from({ length: 300 }, (_, index) => `✔ case ${index} (1ms)`);
  assert.equal(specStatusWithFiles(context, [], [...many, ...totals('ℹ', 300, 0, 300, 0)]), 'success');
});

test('keeps a Node 22 spec point followed by unrelated output', (context) => {
  const report = ['✔ /health (0.2ms)', 'request finished (3ms)', ...totals('ℹ', 1, 0, 1, 0)];
  assert.equal(specStatusWithFiles(context, [], report), 'success');
});

test('closes a Node 22 spec suite by its complete name', () => {
  const name = ' plain (1ms) # sample ';
  const report = (child: string, directive = '') => [`▶ ${name}`, `  ${child}`, `✔ ${name} (0.5ms)${directive}`];
  const passing = '✔ /health (0.2ms)';
  assert.equal(node22(...report(passing), ...totals('ℹ', 1, 1, 1, 0)), 'success');
  assert.equal(node22(...report(passing, ' # TODO'), ...totals('ℹ', 1, 1, 1, 0)), 'success');
  assert.equal(node22(...report('﹣ pending (0.1ms) # SKIP'), ...totals('ℹ', 1, 1, 0, 1)), 'skipped');
});

test('tells a decorated Node 22 spec suite from the file load sharing its name', (context) => {
  const names = [' plain (1ms) # sample ', ' empty '];
  for (const name of names) {
    const run = realSpecRun(context, {
      [name]: '', 'passing.cjs': suiteFile(name, passingChild), 'skipped.cjs': suiteFile(name, skippedChild),
    });
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'passing.cjs'), 'success', name);
    assert.equal(run(name, 'skipped.cjs'), 'unknown', name);
  }
});

test('does not take a numeric count inside a split Node 22 spec file load name as a report total', (context) => {
  const names = ['batch (12ms)\nℹ tests 1\n✔ last', 'batch (12ms)\nℹ tests 0\n✔ last', 'batch (12ms)\nℹ suites 3\n✔ last'];
  const execute = realSpecExecution(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
  });
  for (const name of names) {
    const alone = execute(name);
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
    const beside = execute(name, 'health.cjs');
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
  }
});

test('keeps the longest Node 22 spec file load name when a shorter file matches its start', (context) => {
  const names = ['run (2ms)\nsegment (3ms)\nℹ tests archived\nend', 'run (2ms)\nsegment (3ms)\n✔ more'];
  for (const name of names) {
    const files = { [name]: '', 'health.cjs': suiteFile('routes', passingChild) };
    const execute = realSpecExecution(context, files);
    const shorter = realSpecExecution(context, { ...files, 'run (2ms)\nsegment': '' });
    for (const run of [execute, shorter]) {
      const alone = run(name);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
      const beside = run(name, 'health.cjs');
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
    }
  }
});

test('keeps a Node 22 spec point that only a longer file name would cover', (context) => {
  const report = ['✔ a (1ms)', 'b (2ms)', '✔ c (3ms)', ...totals('ℹ', 2, 0, 2, 0)];
  assert.equal(specStatusWithFiles(context, ['a (1ms)\nb', 'a (1ms)\nb (2ms)\n✔ c'], report), 'success');
});

test('finds every split Node 22 spec file load before trying longer names', (context) => {
  const names = Array.from({ length: 20 }, (_, index) => `load (1ms)\n✔ second${index}`);
  const run = realSpecRun(context, Object.fromEntries(names.map((name) => [name, ''])));
  assert.equal(run(...names), 'unknown');
});
