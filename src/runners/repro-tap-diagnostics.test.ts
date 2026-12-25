import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReproResults, type ReproObservation } from './repro-results.js';
import { nodeReproTapTargets } from './repro-tap-targets.js';
import { classifyTestExecution } from './test-evidence.js';

interface Entry {
  readonly name: string;
  readonly status: 'pass' | 'fail';
  readonly notes: readonly string[];
}

const failureFields = [
  "  location: 'examples/fixture.test.mjs:4:1'",
  "  failureType: 'testCodeFailure'",
  '  error: |-',
  '    Expected values to be strictly equal:',
  '    ',
  '    2 !== 3',
  '    ',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  '  expected: 3',
  '  actual: 2',
  "  operator: 'strictEqual'",
  '  stack: |-',
  '    TestContext.<anonymous> (file://examples/fixture.test.mjs:8:10)',
  '    Test.runInAsyncScope (node:async_hooks:214:14)',
  '    startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)',
];
const prose = 'using local fixture';
const json = '{"observed":2,"rows":1}';
const target = 'accept equal totals';
const other = 'preserve input order';

function report(entries: readonly Entry[]): string {
  const count = (status: Entry['status']) => entries.filter((entry) => entry.status === status).length;
  return [
    'TAP version 13',
    ...entries.flatMap(({ name, status, notes }, index) => [
      `# Subtest: ${name}`,
      `${status === 'fail' ? 'not ok' : 'ok'} ${index + 1} - ${name}`,
      '  ---',
      '  duration_ms: 0.701875',
      "  type: 'test'",
      ...(status === 'fail' ? failureFields : []),
      '  ...',
      ...notes.map((note) => `# ${note}`),
    ]),
    `1..${entries.length}`,
    `# tests ${entries.length}`,
    '# suites 0',
    `# pass ${count('pass')}`,
    `# fail ${count('fail')}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 40.068916',
    '',
  ].join('\n');
}

function pair(status: Entry['status'], first: readonly string[], second: readonly string[]): string {
  return report([{ name: target, status, notes: first }, { name: other, status: 'pass', notes: second }]);
}

function execution(output: string, exitCode: number) {
  return classifyTestExecution({ exitCode, stdout: output, stderr: '' });
}

function targets(output: string, exitCode: number) {
  return nodeReproTapTargets(output, execution(output, exitCode), () => false);
}

function observed(name: string, status: Entry['status'], notes: readonly string[]): ReproObservation {
  return {
    exitCode: status === 'fail' ? 1 : 0,
    signal: null,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdout: report([{ name, status, notes }]),
    stderr: '',
  };
}

const plainRed = pair('fail', [], []);
const notedRed = pair('fail', [prose, json], ['retained two rows']);
const redExecution = execution(plainRed, 1);

test('reads red and green names around prose and JSON diagnostics', () => {
  const notedGreen = pair('pass', [prose, json], ['retained two rows']);
  for (const newline of ['\n', '\r\n']) {
    assert.deepEqual(targets(notedRed.replaceAll('\n', newline), 1), [target]);
    assert.deepEqual(targets(notedGreen.replaceAll('\n', newline), 0), [target, other]);
  }
});

test('matches a red to green transition whichever run has diagnostics', () => {
  const names = { regressionName: target, acceptanceName: other };
  const acceptance = observed(other, 'pass', [json]);
  for (const [before, after] of [[[], []], [[prose, json], []], [[], [prose, json]], [[prose], [json]]] as const) {
    const run = { ...names, acceptance, before: observed(target, 'fail', before) };
    assert.deepEqual(assessReproResults({ ...run, regression: observed(target, 'pass', after) }), { kind: 'pass' });
    assert.deepEqual(assessReproResults({ ...run, regression: observed(target, 'fail', after) }), {
      kind: 'fail',
      failed: ['regression'],
    });
    assert.equal(assessReproResults({ ...run, regression: observed('renamed', 'pass', [...after, target]) }).kind, 'hold');
  }
});

test('holds when any one run prints a summary look-alike between its point and plan', () => {
  const summary = '# tests 1';
  const valid = {
    regressionName: target,
    acceptanceName: other,
    before: observed(target, 'fail', []),
    regression: observed(target, 'pass', []),
    acceptance: observed(other, 'pass', []),
  };
  for (const [role, name, status] of [
    ['before', target, 'fail'],
    ['regression', target, 'pass'],
    ['regression', target, 'fail'],
    ['acceptance', other, 'pass'],
    ['acceptance', other, 'fail'],
  ] as const) {
    const label = `${role} ${status}`;
    const assess = (notes: readonly string[]) => {
      const run = observed(name, status, notes);
      const lines = run.stdout.split('\n');
      const afterPoint = lines.indexOf('  ...') + 1;
      assert.deepEqual(
        lines.slice(afterPoint, afterPoint + notes.length + 2),
        [...notes.map((note) => `# ${note}`), '1..1', summary],
        label,
      );
      return assessReproResults({ ...valid, [role]: run });
    };
    const expected = role === 'before' || status === 'pass' ? { kind: 'pass' } : { kind: 'fail', failed: [role] };
    for (const notes of [[], [prose, json]]) assert.deepEqual(assess(notes), expected, label);
    assert.equal(assess(['tests 1']).kind, 'hold', label);
  }
});

test('accepts ordinary text that only resembles a structural row', () => {
  for (const note of [
    'okay rows kept', 'not okay yet', 'failure was expected', 'subtests retained', '1 row retained', '  indented prose',
    'path C:\\\\rows \\#3', 'first\\nsecond', '日本語の診断', '{"tests":2,"pass":1}',
  ]) assert.deepEqual(targets(pair('fail', [note], [note]), 1), [target], note);
});

test('refuses structural or ambiguous diagnostics after any point', () => {
  for (const note of [
    'Subtest: extra', 'Subtest:', 'subtest extra', '1..2', 'tests 2', '  tests 2', 'suites 0', 'pass 1', 'fail 1',
    'cancelled 0', 'skipped 0', 'todo 0', 'duration_ms 4.5', 'SKIP', 'TODO later', 'row # SKIP', 'Bail out!',
    'Bail out! stopped', 'TAP version 13', 'ok 3 - extra', 'not ok 3 - extra', '    ok 1 - inner', 'bad \\escape',
    'dangling\\', '\x1b[31mtests 2\x1b[39m', 'raw\ttab', 'split\u2028row', '', '  ',
  ]) {
    for (const output of [pair('fail', [prose, note], []), pair('fail', [], [prose, note])]) {
      assert.equal(nodeReproTapTargets(output, redExecution, () => false), undefined, JSON.stringify(note));
    }
  }
});

test('accepts a diagnostic only directly after a closed point block', () => {
  const lines = plainRed.split('\n');
  for (let index = 0; index <= lines.length; index += 1) {
    const output = [...lines.slice(0, index), `# ${prose}`, ...lines.slice(index)].join('\n');
    const expected = lines[index - 1] === '  ...' ? [target] : undefined;
    assert.deepEqual(nodeReproTapTargets(output, redExecution, () => false), expected, `line ${index}`);
  }
});

test('refuses rows that are not top-level diagnostics after a point', () => {
  for (const row of ['', '#', '#note', '  # note', '    # nested note', '    # Subtest: inner', '    ok 1 - inner', 'stray output']) {
    const output = notedRed.replace(`# ${prose}`, row);
    assert.equal(nodeReproTapTargets(output, redExecution, () => false), undefined, JSON.stringify(row));
  }
});

test('keeps refusing broken reports that contain diagnostics', () => {
  assert.deepEqual(nodeReproTapTargets(notedRed, redExecution, () => false), [target]);
  for (const output of [
    notedRed.replace(`# Subtest: ${other}`, '# Subtest: renamed'),
    notedRed.replace(`# Subtest: ${other}\n`, ''),
    notedRed.replace(`\nok 2 - ${other}`, `\nok 3 - ${other}`),
    notedRed.replace(`\nok 2 - ${other}`, `\n# ok 2 - ${other}`),
    notedRed.replaceAll(other, target),
    notedRed.replaceAll(other, 'order.test.mjs'),
    notedRed.replace("'ERR_ASSERTION'", "'ERR_TEST_FAILURE'"),
    notedRed.replace("  type: 'test'\n", "  type: 'suite'\n"),
    notedRed.replace("  type: 'test'\n", "  type: 'test'\n  type: 'test'\n"),
    notedRed.replace(`  ...\n# ${prose}`, `# ${prose}`),
    notedRed.replace('\n1..2\n', '\n1..3\n'),
    notedRed.replace('\n1..2\n', '\n'),
    notedRed.replace('# pass 1\n', '# pass 2\n'),
    notedRed.replace('# cancelled 0\n', '# cancelled 1\n'),
    notedRed.replace('# duration_ms 40.068916', '# duration_ms soon'),
    notedRed.slice(0, notedRed.indexOf('# duration_ms')),
    notedRed + notedRed,
  ]) {
    assert.notEqual(output, notedRed);
    assert.equal(nodeReproTapTargets(output, redExecution, () => false), undefined, output);
  }
  assert.equal(nodeReproTapTargets(notedRed, execution(pair('pass', [], []), 0), () => false), undefined);
  assert.equal(nodeReproTapTargets(notedRed, redExecution, (name) => name === target), undefined);
});

function timersWarning(pid: string): string {
  return `# (node:${pid}) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time`;
}

const warning = timersWarning('42792');
const hint = '# (Use `node --trace-warnings ...` to show where the warning was created)';
const warningPair = [warning, hint];

function withPreamble(output: string, rows: readonly string[]): string {
  const [header = '', ...rest] = output.split('\n');
  return [header, ...rows, ...rest].join('\n');
}

test('reads red and green names after the paired MockTimers warning', () => {
  const notedGreen = pair('pass', [prose, json], ['retained two rows']);
  for (const pid of ['1', '42792', '2147483647']) {
    const rows = [timersWarning(pid), hint];
    for (const newline of ['\n', '\r\n']) {
      assert.deepEqual(targets(withPreamble(notedRed, rows).replaceAll('\n', newline), 1), [target], pid);
      assert.deepEqual(targets(withPreamble(notedGreen, rows).replaceAll('\n', newline), 0), [target, other], pid);
    }
  }
});

test('matches a red to green transition whichever run has the MockTimers warning', () => {
  const observedAfter = (name: string, status: Entry['status'], rows: readonly string[]): ReproObservation => {
    const run = observed(name, status, []);
    return { ...run, stdout: withPreamble(run.stdout, rows) };
  };
  const names = { regressionName: target, acceptanceName: other };
  for (const [before, after] of [[warningPair, []], [[], warningPair], [warningPair, warningPair]] as const) {
    const run = { ...names, before: observedAfter(target, 'fail', before), acceptance: observedAfter(other, 'pass', after) };
    assert.deepEqual(assessReproResults({ ...run, regression: observedAfter(target, 'pass', after) }), { kind: 'pass' });
    assert.deepEqual(assessReproResults({ ...run, regression: observedAfter(target, 'fail', after) }), {
      kind: 'fail',
      failed: ['regression'],
    });
    assert.equal(assessReproResults({ ...run, regression: observedAfter('renamed', 'pass', after) }).kind, 'hold');
    assert.equal(assessReproResults({ ...run, regression: observedAfter(target, 'pass', [warning]) }).kind, 'hold');
  }
});

test('refuses any preamble other than the exact MockTimers warning pair', () => {
  const read = (rows: readonly string[]) => nodeReproTapTargets(withPreamble(plainRed, rows), redExecution, () => false);
  assert.deepEqual(read(warningPair), [target]);
  const pids = ['', '0', '042792', '-1', '+1', '1.5', '4e4', '0x1', ' 42792', '42792 ', '2147483648', '9'.repeat(20)];
  const warnings = [
    `${warning} `, ` ${warning}`, `${warning}.`, warning.slice(2), warning.replace('# ', '#'), warning.replace('# ', '#  '),
    warning.replace('MockTimers', 'SQLite'), warning.replace('ExperimentalWarning', 'DeprecationWarning'),
    warning.replace('(node:', '(bun:'), warning.toLowerCase(), `\x1b[33m${warning}\x1b[39m`,
  ];
  const hints = [
    `${hint} `, ` ${hint}`, `${hint}.`, hint.slice(2), hint.replace('# ', '#'), hint.replaceAll('`', ''),
    hint.replace('--trace-warnings', '--trace-deprecation'), hint.replace('...', '…'),
  ];
  for (const rows of [
    [warning], [hint], [hint, warning], [warning, warning, hint], [warning, hint, hint], [...warningPair, ...warningPair],
    [`# ${prose}`], [`# ${prose}`, ...warningPair], [warning, `# ${prose}`, hint], [...warningPair, `# ${prose}`],
    ['', ...warningPair], [warning, '', hint], [...warningPair, ''], ['TAP version 13', ...warningPair],
    [...warningPair, '# tests 2'], [...warningPair, 'ok 1 - extra'], [...warningPair, '1..2'],
    ...pids.map((pid) => [timersWarning(pid), hint]),
    ...warnings.map((row) => [row, hint]),
    ...hints.map((row) => [warning, row]),
  ]) assert.equal(read(rows), undefined, JSON.stringify(rows));
});

test('accepts the MockTimers warning pair only after the header or a closed point block', () => {
  const lines = plainRed.split('\n');
  for (let index = 0; index <= lines.length; index += 1) {
    const output = [...lines.slice(0, index), ...warningPair, ...lines.slice(index)].join('\n');
    const expected = index === 1 || lines[index - 1] === '  ...' ? [target] : undefined;
    assert.deepEqual(nodeReproTapTargets(output, redExecution, () => false), expected, `line ${index}`);
  }
});

test('keeps refusing broken reports that start with the MockTimers warning', () => {
  const warned = withPreamble(plainRed, warningPair);
  assert.deepEqual(nodeReproTapTargets(warned, redExecution, () => false), [target]);
  for (const output of [
    warned.replace('TAP version 13\n', ''),
    warned.replace('TAP version 13', 'TAP version 14'),
    warned.replace(`# Subtest: ${target}`, '# Subtest: renamed'),
    warned.replace(`# Subtest: ${target}\n`, ''),
    warned.replace(`\nnot ok 1 - ${target}`, `\nnot ok 2 - ${target}`),
    warned.replaceAll(other, target),
    warned.replaceAll(other, 'order.test.mjs'),
    warned.replace("'ERR_ASSERTION'", "'ERR_TEST_FAILURE'"),
    warned.replace("  type: 'test'\n", "  type: 'suite'\n"),
    warned.replace('\n1..2\n', '\n1..3\n'),
    warned.replace('\n1..2\n', '\n'),
    warned.replace('# tests 2\n', '# tests 3\n'),
    warned.replace('# pass 1\n', '# pass 2\n'),
    warned.slice(0, warned.indexOf('# duration_ms')),
    warned + warned,
  ]) {
    assert.notEqual(output, warned);
    assert.equal(nodeReproTapTargets(output, redExecution, () => false), undefined, output);
  }
  assert.equal(targets(withPreamble(report([]), warningPair), 0), undefined);
  assert.equal(nodeReproTapTargets(warned, execution(pair('pass', [], []), 0), () => false), undefined);
  assert.equal(nodeReproTapTargets(warned, redExecution, (name) => name === target), undefined);
});
