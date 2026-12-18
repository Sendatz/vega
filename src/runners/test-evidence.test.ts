import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { classifyTestExecution } from './test-evidence.js';

const cacheDirectory = async (context: TestContext): Promise<string> => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = mkdtempSync(join(cacheRoot, 'svega-test-evidence-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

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

const specStatusWithFiles = async (context: TestContext, files: readonly string[], lines: readonly string[]) => {
  const root = await cacheDirectory(context);
  for (const file of files) writeFileSync(join(root, file), '');
  return classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '', workspace: { cwd: root, root } }).status;
};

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

const suiteFile = (name: string, child: string) =>
  `const { describe, it } = require('node:test'); describe(${JSON.stringify(name)}, () => { ${child} });`;
const passingChild = "it('/health', () => {});";
const skippedChild = "it.skip('pending', () => {});";

const specExecMemo = new Map<string, { readonly status: number | null; readonly stdout: string; readonly stderr: string }>();

function spawnMemoTestEvidence(
  flagArgs: readonly string[],
  fileArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const fileSig = fileArgs.map((arg) => {
    try {
      return [arg, readFileSync(join(cwd, arg), 'utf8')];
    } catch {
      return [arg, null];
    }
  });
  const key = JSON.stringify([
    process.version,
    process.platform,
    process.arch,
    flagArgs,
    env.FORCE_COLOR ?? null,
    env.NO_COLOR ?? null,
    env.NODE_DISABLE_COLORS ?? null,
    fileSig,
  ]);
  const hit = specExecMemo.get(key);
  if (hit !== undefined) return hit;
  const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
  const digest = createHash('sha256').update(key).digest('hex');
  const diskPath = join(memoDir, `${digest}.json`);
  if (existsSync(diskPath)) {
    try {
      const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as {
        readonly status: number | null;
        readonly stdout: string;
        readonly stderr: string;
      };
      if (typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string') {
        specExecMemo.set(key, parsed);
        return parsed;
      }
    } catch {}
  }
  const res = spawnSync(process.execPath, [...flagArgs, ...fileArgs], { cwd, encoding: 'utf8', env });
  const saved = { status: res.status, stdout: res.stdout, stderr: res.stderr };
  specExecMemo.set(key, saved);
  if (saved.status === 0) {
    try {
      mkdirSync(memoDir, { recursive: true });
      const tmp = join(memoDir, `${digest}.${randomUUID().slice(0, 8)}.tmp`);
      writeFileSync(tmp, JSON.stringify(saved));
      renameSync(tmp, diskPath);
    } catch {}
  }
  return saved;
}

const realSpecExecution = async (context: TestContext, files: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv = {}) => {
  const root = await cacheDirectory(context);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(root, name), contents);
  return (...args: readonly string[]) => {
    const { status, stdout, stderr } = spawnMemoTestEvidence(
      ['--test', '--test-reporter', 'spec'],
      args,
      root,
      { ...process.env, NODE_TEST_CONTEXT: undefined, ...env },
    );
    assert.equal(status, 0, stdout + stderr);
    return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
  };
};

const realSpecRun = async (context: TestContext, files: Readonly<Record<string, string>>, env?: NodeJS.ProcessEnv) => {
  const execute = await realSpecExecution(context, files, env);
  return (...args: readonly string[]) => execute(...args).status;
};

test('does not count the first line of a Node 22 spec file load name split by a line feed', async (context) => {
  const run = await realSpecRun(context, { 'x\n': '', 'health.cjs': suiteFile('routes', passingChild) });
  assert.equal(run('x\n'), 'unknown');
  assert.equal(run('x\n', 'health.cjs'), 'success');
});

test('counts a multiline Node 22 spec file load once when its first line looks like a finished test', async (context) => {
  const names = ['load (1ms)\n', 'load (2.45ms)\nnext', 'load (4ms) # text\nend', 'load (1ms) # TODO\n\nmiddle (2ms)\nend'];
  const run = await realSpecRun(context, {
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

test('reads no count or point from inside a split Node 22 spec file load name', async (context) => {
  const names = [
    'measure (14ms)\nℹ tests archived\nend',
    'measure (14ms)\nℹ tests archived\nend',
    'notes\nℹ tests archived',
    'load (1ms)\n✔ second',
    'load (1ms)\n▶ second',
    'load (1ms)\n✖ second (2ms)\n﹣ third',
    'plain\n✔ second',
  ];
  const run = await realSpecRun(context, {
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

test('does not join adjacent Node 22 spec tests that together spell a file name', async (context) => {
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

test('tells a decorated Node 22 spec suite from the file load sharing its name', async (context) => {
  const names = [' plain (1ms) # sample ', ' empty '];
  for (const name of names) {
    const run = await realSpecRun(context, {
      [name]: '', 'passing.cjs': suiteFile(name, passingChild), 'skipped.cjs': suiteFile(name, skippedChild),
    });
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'passing.cjs'), 'success', name);
    assert.equal(run(name, 'skipped.cjs'), 'unknown', name);
  }
});

test('does not take a numeric count inside a split Node 22 spec file load name as a report total', async (context) => {
  const names = ['batch (12ms)\nℹ tests 1\n✔ last', 'batch (12ms)\nℹ tests 0\n✔ last', 'batch (12ms)\nℹ suites 3\n✔ last'];
  const execute = await realSpecExecution(context, {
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

test('keeps the longest Node 22 spec file load name when a shorter file matches its start', async (context) => {
  const names = ['run (2ms)\nsegment (3ms)\nℹ tests archived\nend', 'run (2ms)\nsegment (3ms)\n✔ more'];
  for (const name of names) {
    const files = { [name]: '', 'health.cjs': suiteFile('routes', passingChild) };
    const execute = await realSpecExecution(context, files);
    const shorter = await realSpecExecution(context, { ...files, 'run (2ms)\nsegment': '' });
    for (const run of [execute, shorter]) {
      const alone = run(name);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
      const beside = run(name, 'health.cjs');
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
    }
  }
});

test('keeps a Node 22 spec point that only a longer file name would cover', async (context) => {
  const report = ['✔ a (1ms)', 'b (2ms)', '✔ c (3ms)', ...totals('ℹ', 2, 0, 2, 0)];
  assert.equal(await specStatusWithFiles(context, ['a (1ms)\nb', 'a (1ms)\nb (2ms)\n✔ c'], report), 'success');
});

test('finds every split Node 22 spec file load before trying longer names', async (context) => {
  const names = Array.from({ length: 20 }, (_, index) => `load (1ms)\n✔ second${index}`);
  const run = await realSpecRun(context, Object.fromEntries(names.map((name) => [name, ''])));
  assert.equal(run(...names), 'unknown');
});

test('counts two empty Node 22 spec loads with one normalized name beside a longer file that covers both', async (context) => {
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

test('does not count an empty Node 22 spec file load whose name holds ANSI codes', async (context) => {
  const names = ['a\x1b[31mb', 'a\x1b[31mb (1ms)\n✔ tail', '\x1b[31m\nend'];
  const splits = ['load0 (1ms)\n✔ end0', 'load1 (1ms)\n✔ end1', 'load2 (1ms)\n✔ end2'];
  const files = {
    ...Object.fromEntries([...names, ...splits].map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'health.cjs': suiteFile('routes', passingChild),
  };
  for (const color of ['0', '1']) {
    const run = await realSpecRun(context, files, { FORCE_COLOR: color });
    assert.equal(run('health.cjs'), 'success', color);
    for (const name of names) {
      for (const loads of [[name], [name, ...splits], [...splits, name]]) {
        assert.equal(run(...loads), 'unknown', `${color} ${loads.join()}`);
        assert.equal(run(...loads, 'health.cjs'), 'success', `${color} ${loads.join()}`);
      }
    }
  }
});

test('does not count an empty Node 22 spec file load whose name starts with a line feed', async (context) => {
  const execute = await Promise.all(['0', '1'].map((color) => realSpecExecution(context, {
    '\nend': "console.log('✔ printed (1ms)');",
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  }, { FORCE_COLOR: color })));
  for (const run of execute) {
    const alone = run('\nend');
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1]);
    const beside = run('\nend', 'real.cjs');
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2]);
  }
});

test('does not count a bare Node 22 spec checkmark line as a load without a matching file', async (context) => {
  const report = ['✔ ', 'end (9ms)', '✔ /health (0.2ms)', ...totals('ℹ', 1, 0, 1, 0)];
  assert.equal(await specStatusWithFiles(context, [], report), 'success');
});

test('does not count an empty Node 22 spec file load whose name holds carriage returns', async (context) => {
  const names = ['a\rb (1ms)\n✔ tail', 'a\r\nb (1ms)\n✔ tail', 'a\x1b[31mb (1ms)\r\x1b[31m\n✔ tail'];
  const files = {
    ...Object.fromEntries(names.map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  };
  for (const color of ['0', '1']) {
    const run = await realSpecExecution(context, files, { FORCE_COLOR: color });
    for (const name of names) {
      const alone = run(name);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], `${color} ${JSON.stringify(name)}`);
      const beside = run(name, 'real.cjs');
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], `${color} ${JSON.stringify(name)}`);
    }
  }
});

test('keeps a split Node 22 spec file load apart from an adjacent nested suite and its closing lines', async (context) => {
  const name = 'load (1ms)\n✔ second';
  const nested = (body: string) =>
    `const { describe, it } = require('node:test'); describe('outer', () => { describe('inner', () => { ${body} }); });`;
  const execute = await realSpecExecution(context, {
    [name]: '',
    'hollow.cjs': nested(''),
    'proven.cjs': nested("it('adds', () => require('node:assert/strict').equal(2 + 2, 4));"),
  });
  for (const order of [(file: string) => [name, file], (file: string) => [file, name]]) {
    const hollow = execute(...order('hollow.cjs'));
    assert.deepEqual([hollow.status, hollow.total, hollow.passed], ['unknown', 1, 1]);
    const proven = execute(...order('proven.cjs'));
    assert.deepEqual([proven.status, proven.total, proven.passed], ['success', 2, 2]);
  }
});

const splitLoads = (count: number, printed: boolean) => Object.fromEntries(Array.from({ length: count }, (_, index) => [
  `load${index} (1ms)\n✔ end${index}`, printed && index === 0 ? "console.log('✔ printed (1ms)');" : '',
]));
const assertions = (count: number) =>
  `const test = require('node:test'); for (let index = 0; index < ${count}; index += 1) test('real ' + index, () => {});`;

test('does not count Node 22 spec file loads left unresolved by the crossing probe limit', async (context) => {
  for (const count of [32, 33, 40]) {
    for (const printed of [true, false]) {
      const files = splitLoads(count, printed);
      const names = Object.keys(files);
      const run = await realSpecRun(context, { ...files, 'one.cjs': assertions(1), 'many.cjs': assertions(100) });
      assert.equal(run(...names), 'unknown', `${count} ${printed}`);
      assert.equal(run(...names, 'many.cjs'), 'success', `${count} ${printed}`);
      if (!printed) assert.equal(run(...names, 'one.cjs'), 'success', `${count} ${printed}`);
    }
  }
});

const printedPoints = (count: number) => Array.from({ length: count }, (_, index) => `✔ printed ${index} (1ms)`);
const oneTestReport = ['✔ real (1ms)', ...totals('ℹ', 1, 0, 1, 0)];

test('keeps unresolved Node spec loads out of a report completed before them', async (context) => {
  for (const count of [7, 8, 9, 10]) {
    const noisy = [...printedPoints(count), ...oneTestReport];
    assert.equal(await specStatusWithFiles(context, [], [...oneTestReport, ...noisy]), 'success', `pair ${count}`);
    assert.equal(await specStatusWithFiles(context, [], [...oneTestReport, ...printedPoints(count)]), 'success', `post ${count}`);
  }
  assert.equal(await specStatusWithFiles(context, [], [...printedPoints(10), ...oneTestReport]), 'unknown');
});

test('counts a Node 22 spec test that probed labels leave no room to be a split file load', async (context) => {
  for (const count of [32, 33, 40]) {
    const run = await realSpecRun(context, {
      ...splitLoads(count, true), 'small.cjs': assertions(1), 'many.cjs': assertions(100),
    });
    const names = Object.keys(splitLoads(count, true));
    assert.equal(run(...names), 'unknown', `${count}`);
    assert.equal(run(...names, 'small.cjs'), 'success', `${count}`);
  }
  const logs = printedPoints(5).map((line) => `console.log(${JSON.stringify(line)});`).join('');
  assert.equal((await realSpecRun(context, { 'small.cjs': logs + assertions(5) }))('small.cjs'), 'success');
});

test('does not rule out a Node 22 spec file load whose name the output normalization changed', async (context) => {
  for (const code of ['\x1b[31m', '\r']) {
    const printed = { [`a${code}b (1ms)\n✔ tail`]: "console.log('✔ printed (1ms)');" };
    const files = { ...printed, ...splitLoads(20, false) };
    assert.equal((await realSpecRun(context, files))(...Object.keys(files)), 'unknown', JSON.stringify(code));
  }
});

test('does not count an empty Node TAP file load whose name holds ANSI codes', async (context) => {
  const name = 'label\x1b[31mred';
  const root = await cacheDirectory(context);
  writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'real.cjs'), "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));");
  for (const color of ['0', '1']) {
    const execute = (...args: readonly string[]) => {
      const { status, stdout, stderr } = spawnMemoTestEvidence(
        ['--test', '--test-reporter', 'tap'],
        args,
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color },
      );
      assert.equal(status, 0, stdout + stderr);
      return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
    };
    const alone = execute(name);
    assert.deepEqual([alone.status, alone.format, alone.total], ['unknown', 'tap', 1], color);
    const beside = execute(name, 'real.cjs');
    assert.deepEqual([beside.status, beside.format, beside.total], ['success', 'tap', 2], color);
  }
});

test('treats a startup failure with an empty message as not run', () => {
  assert.deepEqual(
    classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 1 }), stderr: '', startupFailure: '' }),
    { status: 'not-run' },
  );
});

test('keeps a noisy Node 22 spec report proven in a directory of 300 entries', async (context) => {
  const filler = Object.fromEntries(Array.from({ length: 299 }, (_, index) => [`fill${index}.cjs`, '']));
  const logs = printedPoints(40).join('\n');
  const run = await realSpecRun(context, {
    ...filler, 'noisy.cjs': `console.log(${JSON.stringify(logs)}); ${assertions(100)}`,
  });
  assert.equal(run('noisy.cjs'), 'success');
});

test('counts just one real Node spec test after noisy printed points and rejects logging alone', async (context) => {
  const logs = "console.log(Array(40).fill('✔ printed (1ms)').join('\\n'));";
  const execute = await realSpecExecution(context, {
    'empty.cjs': logs,
    empty: logs,
    'sample.cjs': logs + "require('node:test')('real', () => require('node:assert/strict').equal(2 + 2, 4));",
  });
  for (const name of ['empty.cjs', 'empty']) assert.equal(execute(name).status, 'unknown', name);
  assert.deepEqual(execute('sample.cjs'), {
    status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
});

test('keeps a noisy empty Node spec file unproven when its load resembles a closer or spans Unicode lines', async (context) => {
  const logs = `console.log(${JSON.stringify(printedPoints(40).join('\n'))});`;
  const run = await realSpecRun(context, {
    'empty.cjs': logs + "console.log('▶ empty.cjs\\n  ✔ printed child (1ms)');",
    'line\u2028break.cjs': logs,
    'paragraph\u2029break.cjs': logs,
  });
  for (const name of ['empty.cjs', 'line\u2028break.cjs', 'paragraph\u2029break.cjs']) {
    assert.equal(run(name), 'unknown', name);
  }
});

const noisySpec = [...printedPoints(40), ...oneTestReport].join('\n');

test('requires enough points in the summary color mode for each noisy Node spec block and stream', async (context) => {
  const root = await cacheDirectory(context);
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  for (const color of ['0', '1']) {
    const printed = color === '1' ? '✔ printed (1ms)' : '\x1b[32m✔ printed \x1b[90m(1ms)\x1b[39m\x1b[39m';
    const logs = `console.log(${JSON.stringify(Array(40).fill(printed).join('\n'))});`;
    const run = (name: string, code: string) => {
      writeFileSync(join(root, name), logs + code);
      const { status, stdout, stderr } = spawnMemoTestEvidence(
        ['--test', '--test-reporter', 'spec'],
        [name],
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined },
      );
      assert.equal(status, 0, stdout + stderr);
      return stdout;
    };
    const empty = run('empty.cjs', '');
    const missing = empty.split('\n').filter((line) => !line.includes('✔ empty.cjs')).join('\n');
    assert.notEqual(missing, empty);
    assert.equal(classify(empty), 'unknown', color);
    assert.equal(classify(missing), 'unknown', color);
    assert.equal(classify('', missing), 'unknown', color);
    const passing = run('pass.cjs', assertions(2));
    assert.equal(classify(passing), 'success', color);
    const complete = passing.replace(/^.*ℹ tests 2.*$/m, `${printed}\n$&`);
    const surplus = complete.replace(/^.*✔ real 0.*$/m, '$&\n$&');
    const short = complete.split('\n').filter((line) => !line.includes('✔ real 1')).join('\n');
    assert.equal(classify(complete), 'success', color);
    assert.equal(classify(surplus + complete), 'success', color);
    assert.equal(classify(surplus, complete), 'success', color);
    assert.equal(classify(short), 'unknown', color);
    assert.equal(classify(surplus + short), 'unknown', color);
    assert.equal(classify(short + surplus), 'unknown', color);
    assert.equal(classify(surplus, short), 'unknown', color);
    assert.equal(classify(short, surplus), 'unknown', color);
  }
});

test('resolves noisy Node spec output only after both streams agree on complete passing counts', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'test.cjs'), '');
  const classify = (stdout: string, stderr: string, exitCode = 0) =>
    classifyTestExecution({ exitCode, stdout, stderr, workspace: { cwd: root, root } });
  const pass = { status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };
  assert.deepEqual(classify('', noisySpec), pass);
  assert.deepEqual(classify(noisySpec, noisySpec), pass);
  assert.deepEqual(classify(noisySpec + noisySpec, ''), pass);
  for (const other of [noisySpec.slice(0, noisySpec.indexOf('ℹ todo')), 'ℹ tests bad\n', tap({ tests: 2, pass: 2 })]) {
    assert.equal(classify(noisySpec, other).status, 'unknown');
    assert.equal(classify(other, noisySpec).status, 'unknown');
  }
  assert.equal(classify(noisySpec, '', 1).status, 'failure');
  assert.equal(classify(noisySpec, tap({ tests: 1, pass: 0, fail: 1 })).status, 'failure');
  for (const name of ['dir/real', 'dir\\real']) {
    assert.equal(classify(noisySpec.replace('real', name), '').status, 'unknown', name);
  }
  writeFileSync(join(root, 'line\nbreak'), '');
  assert.equal(classify(noisySpec, '').status, 'unknown');
});

test('shares the remaining directory budget across noisy Node spec streams', async (context) => {
  const root = await cacheDirectory(context);
  for (let index = 0; index < 110; index += 1) writeFileSync(join(root, `file${index}.cjs`), '');
  const classify = (stderr: string) =>
    classifyTestExecution({ exitCode: 0, stdout: noisySpec, stderr, workspace: { cwd: root, root } }).status;
  const distinct = noisySpec.replaceAll('printed', 'logged');
  assert.equal(classify(distinct), 'success');
  writeFileSync(join(root, 'extra.cjs'), '');
  assert.equal(classify(distinct), 'unknown');
  assert.equal(classify(noisySpec), 'success');
});

test('keeps noisy Node spec loads unproven after an unterminated log line', async (context) => {
  const logs = `console.log(${JSON.stringify(printedPoints(40).join('\n'))});`;
  const files = Object.fromEntries(['noise', ' ', '▶ ', '✔ partial', '\r', '\x1b[31m '].flatMap((prefix, index) =>
    [`empty${index}.cjs`, `empty${index}`].map((name) => [name, `${logs}process.stdout.write(${JSON.stringify(prefix)});`])));
  for (const color of ['0', '1']) {
    const run = await realSpecRun(context, {
      ...files,
      'pass.cjs': logs + assertions(1),
      'summary.cjs': logs + `console.log(${JSON.stringify(oneTestReport.join('\n'))});`,
    }, { FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined });
    assert.equal(run('pass.cjs'), 'success', color);
    assert.equal(run('summary.cjs'), 'unknown', color);
    for (const name of Object.keys(files)) assert.equal(run(name), 'unknown', `${color} ${name}`);
  }
});

test('does not promote noisy Node spec output with ambiguous points or summaries', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'empty.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  const load = oneTestReport.join('\n').replace('real', 'empty.cjs');
  for (const prefix of [' ', '\t', 'log', '✖ ', '\r', '✔ partial', '\x1b[31m', 'log\x1b[32m']) {
    const output = noisySpec.replace('✔ real', `${prefix}✔ real`);
    assert.equal(classify(output), 'unknown', JSON.stringify(prefix));
    assert.equal(classify('', output), 'unknown', JSON.stringify(prefix));
  }
  for (const output of [
    noisySpec.replace('✔ real', '▶ parent\n  ✔ real'),
    noisySpec.replace('ℹ suites 0', 'ℹ suites 1'),
    noisySpec.replace('✔ real (1ms)', '✔ incomplete'),
    noisySpec + '✔ partial',
    noisySpec + 'printed✔ partial ℹ tests 1',
    noisySpec + '  ℹ tests 1',
    noisySpec + 'ℹ suites 0',
    noisySpec + load,
    load + noisySpec,
  ]) assert.equal(classify(output), 'unknown', output);
  assert.equal(classify(noisySpec, load), 'unknown');
  assert.equal(classify(load, noisySpec), 'unknown');
  assert.equal(classify(noisySpec.replaceAll('\n', '\r\n')), 'success');
});

test('requires complete adjacent Node spec blocks on both streams to resolve noisy points', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'sample.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  for (const partial of [
    'TAP version 13\n# Subtest: broken\nnot ok 1 - broken\n',
    'FAIL example.test.js\n',
    '\n',
    '✔ partial\n',
    '✔ partial (1ms)\n',
    'ℹ duration_ms 1\n',
  ]) {
    assert.equal(classify(noisySpec, partial), 'unknown', partial);
    assert.equal(classify(partial, noisySpec), 'unknown', partial);
    assert.equal(classify(noisySpec + partial), 'unknown', partial);
  }
  for (const output of [
    noisySpec + 'extra\n' + noisySpec,
    noisySpec.replace('ℹ suites 0\nℹ pass 1', 'ℹ pass 1\nℹ suites 0'),
    noisySpec.replace('ℹ tests 1', 'ℹ tests 01'),
    noisySpec.replace('ℹ fail 0', 'ℹ fail  0'),
    noisySpec.replace('ℹ suites 0', '\x1b[31mℹ suites 0\x1b[39m'),
    noisySpec.replace('✔ real', '✔ re\x1b[32mal'),
    noisySpec.replace('✔ real', '✔ re\x00al'),
    noisySpec.replace('✔ real', '✔ \t'),
    noisySpec.replace('✔ real', '✔ real # SKIP'),
    noisySpec.replace('ℹ duration_ms 40.1', 'ℹ duration_ms 1.'),
    noisySpec.slice(0, noisySpec.indexOf('ℹ duration_ms')),
    noisySpec.slice(0, -1),
    '\n' + noisySpec,
  ]) {
    assert.equal(classify(output), 'unknown', JSON.stringify(output));
    assert.equal(classify('', output), 'unknown', JSON.stringify(output));
  }
});
