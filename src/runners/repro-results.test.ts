import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReproResults, type ReproObservation } from './repro-results.js';

const regressionName = 'keeps the saved value';
const acceptanceName = 'returns the new value';

type Point = 'pass' | 'fail' | 'crash' | 'skip' | 'todo';

function block(name: string, point: Point, number: number): string[] {
  const failed = point === 'fail' || point === 'crash';
  const directive = point === 'skip' ? ' # SKIP' : point === 'todo' ? ' # TODO' : '';
  return [
    `# Subtest: ${name}`,
    `${failed ? 'not ok' : 'ok'} ${number} - ${name}${directive}`,
    '  ---',
    '  duration_ms: 0.5',
    "  type: 'test'",
    ...(failed ? ["  failureType: 'testCodeFailure'", "  error: 'broken'"] : []),
    ...(point === 'fail' ? ["  code: 'ERR_ASSERTION'", "  name: 'AssertionError'"] : []),
    ...(point === 'crash' ? ["  code: 'ERR_TEST_FAILURE'", "  name: 'TypeError'"] : []),
    '  ...',
  ];
}

function tap(...points: readonly (readonly [string, Point])[]): string {
  const count = (...kinds: readonly Point[]) => points.filter(([, point]) => kinds.includes(point)).length;
  return [
    'TAP version 13',
    ...points.flatMap(([name, point], index) => block(name, point, index + 1)),
    `1..${points.length}`,
    `# tests ${points.length}`,
    '# suites 0',
    `# pass ${count('pass')}`,
    `# fail ${count('fail', 'crash')}`,
    '# cancelled 0',
    `# skipped ${count('skip')}`,
    `# todo ${count('todo')}`,
    '# duration_ms 40.5',
    '',
  ].join('\n');
}

function observed(stdout: string, exitCode: number): ReproObservation {
  return { exitCode, signal: null, timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdout, stderr: '' };
}

const passed = (name: string) => observed(tap([name, 'pass']), 0);
const failed = (name: string) => observed(tap([name, 'fail']), 1);
const good = {
  regressionName,
  acceptanceName,
  before: failed(regressionName),
  regression: passed(regressionName),
  acceptance: passed(acceptanceName),
};
const roles = ['before', 'regression', 'acceptance'] as const;

function kindWith(role: (typeof roles)[number], run: unknown): string {
  return assessReproResults({ ...good, [role]: run }).kind;
}

test('accepts a failed base followed by two named passes', () => {
  assert.deepEqual(assessReproResults(good), { kind: 'pass' });
});

test('reports failed candidate runs by role in a fixed order', () => {
  const regression = failed(regressionName);
  const acceptance = failed(acceptanceName);
  assert.deepEqual(assessReproResults({ ...good, regression }), { kind: 'fail', failed: ['regression'] });
  assert.deepEqual(assessReproResults({ ...good, acceptance }), { kind: 'fail', failed: ['acceptance'] });
  assert.deepEqual(assessReproResults({ ...good, regression, acceptance }), { kind: 'fail', failed: ['regression', 'acceptance'] });
});

test('holds when the base passes or fails a different test', () => {
  assert.equal(kindWith('before', passed(regressionName)), 'hold');
  assert.equal(kindWith('before', failed(acceptanceName)), 'hold');
});

test('holds a missing or unusable run even when the other candidate failed', () => {
  const { acceptance: _omitted, ...partial } = good;
  assert.deepEqual(assessReproResults({ ...partial, regression: failed(regressionName) }), {
    kind: 'hold',
    reason: 'acceptance run is missing or unusable',
  });
  for (const role of roles) assert.equal(kindWith(role, undefined), 'hold');
});

test('holds interrupted, truncated, noisy and incomplete observations', () => {
  const broken: readonly Readonly<Record<string, unknown>>[] = [
    { exitCode: null }, { exitCode: 2 }, { signal: 'SIGTERM' }, { signal: undefined }, { timedOut: true },
    { timedOut: undefined }, { stdoutTruncated: true }, { stderrTruncated: true }, { stderr: 'warning' },
    { stdout: undefined },
  ];
  for (const role of roles) {
    for (const change of broken) assert.equal(kindWith(role, { ...good[role], ...change }), 'hold', `${role} ${JSON.stringify(change)}`);
  }
});

test('holds reports that are not exactly one unskipped named test', () => {
  for (const role of roles) {
    const name = role === 'acceptance' ? acceptanceName : regressionName;
    const exitCode = role === 'before' ? 1 : 0;
    const main: Point = role === 'before' ? 'fail' : 'pass';
    const reports = [
      '',
      'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n',
      tap([name, 'skip']),
      tap([name, 'todo']),
      tap([name, main], ['extra', 'pass']),
      tap([name, main], [name, main]),
      tap([name, main], ['extra', 'skip']),
      tap(['another name', main]),
      tap([name, main]).replace('# tests 1', '# tests 2'),
      tap([name, main]).replace('# cancelled 0', '# cancelled 1'),
      tap([name, main]).slice(0, -20),
      `unexpected output\n${tap([name, main])}`,
    ];
    for (const stdout of reports) assert.equal(kindWith(role, observed(stdout, exitCode)), 'hold', `${role}\n${stdout}`);
  }
});

test('holds non-assertion crashes and exit codes that contradict the report', () => {
  for (const role of roles) {
    const name = role === 'acceptance' ? acceptanceName : regressionName;
    assert.equal(kindWith(role, observed(tap([name, 'crash']), 1)), 'hold');
    assert.equal(kindWith(role, observed(tap([name, 'fail']), 0)), 'hold');
    assert.equal(kindWith(role, observed(tap([name, 'pass']), 1)), 'hold');
  }
});

test('holds blank, padded, multiline or identical test names', () => {
  for (const name of ['', '  ', ` ${regressionName}`, 'two\nlines', acceptanceName]) {
    assert.deepEqual(assessReproResults({ ...good, regressionName: name }), { kind: 'hold', reason: 'invalid test names' });
  }
});
